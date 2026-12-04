const cfg = require('../config');
const db = require('../db');
const transport = require('./transport');

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

const TRIP_COLUMNS = [
  'vendor_name',
  'tpep_pickup_datetime',
  'tpep_dropoff_datetime',
  'trip_distance',
  'total_amount',
];

const NUMERIC_COLUMNS = new Set(['trip_distance', 'total_amount']);
const DATETIME_COLUMNS = new Set(['tpep_pickup_datetime', 'tpep_dropoff_datetime']);
const OPERATIONS = new Set(['insert', 'update', 'delete']);
const SUCCESS_STATUSES = new Set(['applied', 'duplicate', 'stale', 'skipped']);
const MAX_TRIP_ID = 4294967295;

function parseTripId(value, { allowNull = false } = {}) {
  if (value === null || value === undefined || String(value).trim() === '') {
    if (allowNull) return null;
    throw new HttpError(400, 'trip_id is required and must be a positive integer');
  }

  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_TRIP_ID) {
    throw new HttpError(400, 'trip_id must be a positive 32-bit integer');
  }
  return id;
}

function parseNoteId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, 'note_id must be a positive integer');
  }
  return id;
}

// Optimistic concurrency control (OCC). A caller that read a row can send the
// last_modified value it saw. The write is accepted only if the row is still at
// that version, so a concurrent update cannot be silently lost.
function parseExpectedLastModified(value) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new HttpError(400, 'expected_last_modified must be a non-negative integer');
  }
  return version;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pad(value) {
  return String(value).padStart(2, '0');
}

function toMysqlDateTime(value, column) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new HttpError(400, `${column} must be a valid datetime`);
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ` +
      `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
  }

  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?$/);
    if (match) {
      const [year, month, day] = match[1].split('-').map(Number);
      const [hour, minute, second] = match[2].split(':').map(Number);
      const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
      const valid = !Number.isNaN(parsed.getTime()) &&
        parsed.getUTCFullYear() === year &&
        parsed.getUTCMonth() === month - 1 &&
        parsed.getUTCDate() === day &&
        parsed.getUTCHours() === hour &&
        parsed.getUTCMinutes() === minute &&
        parsed.getUTCSeconds() === second;
      if (valid) return `${match[1]} ${match[2]}`;
    }
  }

  throw new HttpError(400, `${column} must be a datetime string`);
}

function normalizeField(column, value) {
  if (column === 'vendor_name') {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new HttpError(400, 'vendor_name is required and must be a non-empty string');
    }
    if (value.trim().length > 100) {
      throw new HttpError(400, 'vendor_name must be at most 100 characters');
    }
    return value.trim();
  }

  if (NUMERIC_COLUMNS.has(column)) {
    const number = Number(value);
    const invalidType = typeof value === 'boolean' || Array.isArray(value);
    const blankString = typeof value === 'string' && value.trim() === '';
    if (invalidType || blankString || value === null || value === undefined || !Number.isFinite(number)) {
      throw new HttpError(400, `${column} must be a finite number`);
    }
    return number;
  }

  if (DATETIME_COLUMNS.has(column)) return toMysqlDateTime(value, column);

  throw new HttpError(400, `Unknown trip field: ${column}`);
}

/**
 * Builds a complete set of trip fields. Updates merge the supplied fields with
 * the locked existing row so the outbox always carries a full-row payload.
 */
function normalizeTripFields(input, existing, { requireAll }) {
  const source = isPlainObject(input) ? input : {};
  const fields = {};

  for (const column of TRIP_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(source, column) && source[column] !== undefined) {
      fields[column] = normalizeField(column, source[column]);
    } else if (existing) {
      fields[column] = normalizeField(column, existing[column]);
    } else if (requireAll) {
      throw new HttpError(400, `${column} is required`);
    }
  }

  if (!requireAll && !existing && Object.keys(fields).length === 0) {
    throw new HttpError(400, 'At least one trip field is required');
  }

  return fields;
}

function normalizeReplicaRow(payload, tripId) {
  let row = payload;
  if (typeof row === 'string') {
    try {
      row = JSON.parse(row);
    } catch (_) {
      throw new HttpError(400, 'Replication payload is not valid JSON');
    }
  }
  if (!isPlainObject(row)) throw new HttpError(400, 'Replication payload must be an object');

  const payloadTripId = parseTripId(row.trip_id);
  if (payloadTripId !== tripId) {
    throw new HttpError(400, `Payload trip_id ${payloadTripId} does not match note trip_id ${tripId}`);
  }

  const fields = normalizeTripFields(row, null, { requireAll: true });
  const lastModified = Number(row.last_modified);
  if (!Number.isSafeInteger(lastModified) || lastModified < 0) {
    throw new HttpError(400, 'last_modified must be a non-negative integer');
  }

  if (typeof row.last_origin !== 'string' || row.last_origin.trim() === '') {
    throw new HttpError(400, 'last_origin is required');
  }

  const isDeleted = Number(row.is_deleted);
  if (isDeleted !== 0 && isDeleted !== 1) {
    throw new HttpError(400, 'is_deleted must be 0 or 1');
  }

  return {
    trip_id: tripId,
    ...fields,
    last_modified: lastModified,
    last_origin: row.last_origin.trim().slice(0, 16),
    is_deleted: isDeleted,
  };
}

function readRowForUpdate(conn, tripId) {
  return conn.query('SELECT * FROM trips WHERE trip_id = ? FOR UPDATE', [tripId])
    .then(([rows]) => rows[0] || null);
}

function targetFor(tripId) {
  return cfg.nodeId === 'hera' ? cfg.ownerOf(tripId) : 'hera';
}

async function allocateId(conn) {
  const { start, step } = cfg.idAllocation;

  await conn.query(
    "INSERT IGNORE INTO node_state (name, value) VALUES ('next_id', ?)",
    [String(start)]
  );

  const [[state]] = await conn.query(
    "SELECT value FROM node_state WHERE name = 'next_id' FOR UPDATE"
  );

  let id = Number(state.value);
  if (!Number.isSafeInteger(id) || id <= 0 || id > MAX_TRIP_ID) id = start;

  // A copied database or manual node_state edit can leave next_id on the
  // wrong parity. Move it onto this node's interval before stepping by 2.
  let next = id;
  while (!cfg.ownsRow(cfg.nodeId, next)) {
    next += 1;
    if (next > MAX_TRIP_ID) throw new HttpError(500, 'No trip IDs remain for this node');
  }

  // Skip ids that already exist (for example after a partial reload).
  for (;;) {
    if (cfg.ownsRow(cfg.nodeId, next)) {
      const [used] = await conn.query('SELECT trip_id FROM trips WHERE trip_id = ?', [next]);
      if (used.length === 0) break;
    }
    next += step;
    if (next > MAX_TRIP_ID) throw new HttpError(500, 'No trip IDs remain for this node');
  }

  await conn.query(
    "UPDATE node_state SET value = ? WHERE name = 'next_id'",
    [String(next + step)]
  );

  return next;
}

async function getFlag(name, conn) {
  const run = conn
    ? (sql, params) => conn.query(sql, params).then(([rows]) => rows)
    : db.query;
  const rows = await run('SELECT value FROM node_state WHERE name = ?', [name]);
  return rows.length > 0 && String(rows[0].value) === '1';
}

async function setFlag(name, on) {
  await db.query(
    'INSERT INTO node_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)',
    [name, on ? '1' : '0']
  );
}

/**
 * The public write path. It owns the local transaction, which includes both the
 * trips change and the outbox note.
 *
 * `expectedLastModified` enables OCC: the row is locked with SELECT ... FOR
 * UPDATE, so two such writes for the same row are serialized by the authority
 * node and the stale one is rejected with 409 instead of overwriting the other.
 */
async function writeLocal(op, tripId, input = {}, { isolation, expectedLastModified } = {}) {
  if (!OPERATIONS.has(op)) throw new HttpError(400, `Unknown operation: ${op}`);
  const expectedVersion = op === 'insert'
    ? undefined
    : parseExpectedLastModified(expectedLastModified);

  return db.withTransaction(async (conn) => {
    let id = parseTripId(tripId, { allowNull: op === 'insert' });
    if (id === null) id = await allocateId(conn);

    if (!cfg.ownsRow(cfg.nodeId, id)) {
      throw new HttpError(
        403,
        `${cfg.nodeId} does not own trip ${id}; send this write to ${cfg.ownerOf(id)}`
      );
    }

    const existing = await readRowForUpdate(conn, id);
    const live = Boolean(existing) && Number(existing.is_deleted) === 0;

    if (op === 'insert') {
      if (live) throw new HttpError(409, `Trip ${id} already exists`);
    } else {
      // Check the version before the liveness check so a delete-vs-delete race
      // reports a version conflict (409) rather than a misleading 404.
      if (expectedVersion !== undefined) {
        if (!existing) throw new HttpError(404, `Trip ${id} not found`);
        const currentVersion = Number(existing.last_modified);
        if (currentVersion !== expectedVersion) {
          throw new HttpError(
            409,
            `Version conflict on trip ${id}: expected last_modified ${expectedVersion}, ` +
              `but the row is at ${currentVersion}`,
            {
              expected_last_modified: expectedVersion,
              current_last_modified: currentVersion,
            }
          );
        }
      }
      if (!live) throw new HttpError(404, `Trip ${id} not found`);
    }

    if (op === 'update' && !TRIP_COLUMNS.some(
      (column) => Object.prototype.hasOwnProperty.call(input || {}, column)
    )) {
      throw new HttpError(400, 'At least one trip field is required');
    }

    const fields = normalizeTripFields(
      input,
      op === 'insert' ? null : existing,
      { requireAll: op === 'insert' }
    );

    const lastModified = Math.max(
      Date.now(),
      existing ? Number(existing.last_modified) + 1 : 0
    );

    const row = {
      trip_id: id,
      ...fields,
      last_modified: lastModified,
      last_origin: cfg.nodeId,
      is_deleted: op === 'delete' ? 1 : 0,
    };

    // The row may already exist as a soft-deleted tombstone. Upsert keeps the
    // insert path idempotent while still allowing re-insert after a delete.
    const sqlStatement = `INSERT INTO trips (trip_id, vendor_name, tpep_pickup_datetime, tpep_dropoff_datetime,
                          trip_distance, total_amount, last_modified, last_origin, is_deleted)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE
         vendor_name = VALUES(vendor_name),
         tpep_pickup_datetime = VALUES(tpep_pickup_datetime),
         tpep_dropoff_datetime = VALUES(tpep_dropoff_datetime),
         trip_distance = VALUES(trip_distance),
         total_amount = VALUES(total_amount),
         last_modified = VALUES(last_modified),
         last_origin = VALUES(last_origin),
         is_deleted = VALUES(is_deleted)`;
    const sqlParameters = [
      id, row.vendor_name, row.tpep_pickup_datetime, row.tpep_dropoff_datetime,
      row.trip_distance, row.total_amount, row.last_modified, row.last_origin, row.is_deleted,
    ];
    await conn.query(sqlStatement, sqlParameters);

    const target = targetFor(id);
    const [result] = await conn.query(
      'INSERT INTO outbox (origin_node, operation, trip_id, payload, target_node) VALUES (?,?,?,?,?)',
      [cfg.nodeId, op, id, JSON.stringify(row), target]
    );

    return { row, note_id: result.insertId, target, sql_statement: sqlStatement, sql_parameters: sqlParameters };
  }, { isolation });
}

function isNewer(incoming, existing) {
  const incomingTs = Number(incoming.last_modified);
  const existingTs = Number(existing.last_modified);
  if (incomingTs !== existingTs) return incomingTs > existingTs;
  return String(incoming.last_origin) > String(existing.last_origin);
}

function applyReplicaRow(conn, row) {
  return conn.query(
    `INSERT INTO trips (trip_id, vendor_name, tpep_pickup_datetime, tpep_dropoff_datetime,
                        trip_distance, total_amount, last_modified, last_origin, is_deleted)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       vendor_name = VALUES(vendor_name),
       tpep_pickup_datetime = VALUES(tpep_pickup_datetime),
       tpep_dropoff_datetime = VALUES(tpep_dropoff_datetime),
       trip_distance = VALUES(trip_distance),
       total_amount = VALUES(total_amount),
       last_modified = VALUES(last_modified),
       last_origin = VALUES(last_origin),
       is_deleted = VALUES(is_deleted)`,
    [
      row.trip_id, row.vendor_name, row.tpep_pickup_datetime, row.tpep_dropoff_datetime,
      row.trip_distance, row.total_amount, row.last_modified, row.last_origin, row.is_deleted,
    ]
  );
}

/**
 * Receiver path. The receipt and the data change commit together. A duplicate
 * note is a harmless success; this is what makes worker retries safe.
 */
async function applyEvent(note) {
  if (!isPlainObject(note)) throw new HttpError(400, 'Replication note must be an object');

  const origin = String(note.origin_node || '').trim();
  if (!cfg.nodes.includes(origin)) throw new HttpError(400, 'Invalid origin_node');

  const noteId = parseNoteId(note.note_id);
  const tripId = parseTripId(note.trip_id);
  if (!OPERATIONS.has(note.operation)) throw new HttpError(400, 'Invalid operation');

  if (!cfg.ownsRow(cfg.nodeId, tripId)) return 'skipped';

  return db.withTransaction(async (conn) => {
    // Insert the receipt first. A repeated note is answered before the payload
    // is validated, so retries are harmless even if the original payload was
    // mutated in transit.
    try {
      await conn.query(
        'INSERT INTO replication_log (origin_node, note_id) VALUES (?, ?)',
        [origin, noteId]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') return 'duplicate';
      throw err;
    }

    // If first-time validation fails, the throw rolls back the receipt with the
    // rest of the transaction, so the sender can retry after fixing the note.
    const row = normalizeReplicaRow(note.payload, tripId);
    if (row.last_origin !== origin) {
      throw new HttpError(400, 'Payload last_origin does not match origin_node');
    }

    const existing = await readRowForUpdate(conn, tripId);
    if (existing && !isNewer(row, existing)) return 'stale';

    await applyReplicaRow(conn, row);
    return 'applied';
  });
}

const BATCH = 20;
const MAX_BACKOFF_MS = 15000;
const retryState = {};
let running = false;
let timer = null;

async function deliverNote(target, note) {
  let payload = note.payload;
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch (_) {
      throw new Error(`Outbox note ${note.note_id} has an invalid JSON payload`);
    }
  }

  const { data } = await transport.post(target, '/internal/replicate', {
    origin_node: note.origin_node,
    note_id: note.note_id,
    operation: note.operation,
    trip_id: note.trip_id,
    payload,
  });

  if (!data || !SUCCESS_STATUSES.has(String(data.status))) {
    throw new Error(`Unexpected reply from ${target}: ${JSON.stringify(data)}`);
  }
}

async function tick({ force = false } = {}) {
  if (running) return { skipped: 'already running' };
  running = true;
  const summary = { delivered: 0, failed: 0, blocked: false };

  try {
    if (await getFlag('block_outbound')) {
      summary.blocked = true;
      return summary;
    }

    const targets = await db.query(
      "SELECT DISTINCT target_node FROM outbox WHERE status = 'PENDING'"
    );

    for (const { target_node: target } of targets) {
      const state = retryState[target] || { failures: 0, notBefore: 0 };
      if (!force && Date.now() < state.notBefore) continue;

      const notes = await db.query(
        "SELECT * FROM outbox WHERE status = 'PENDING' AND target_node = ? ORDER BY note_id LIMIT ?",
        [target, BATCH]
      );

      for (const note of notes) {
        try {
          await deliverNote(target, note);
          await db.query(
            "UPDATE outbox SET status = 'APPLIED', applied_at = NOW(), last_error = NULL WHERE note_id = ?",
            [note.note_id]
          );
          retryState[target] = { failures: 0, notBefore: 0 };
          summary.delivered++;
        } catch (err) {
          const failures = (retryState[target]?.failures || 0) + 1;
          retryState[target] = {
            failures,
            notBefore: Date.now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** failures),
          };
          await db.query(
            'UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE note_id = ?',
            [String(err.message).slice(0, 255), note.note_id]
          );
          summary.failed++;
          break;
        }
      }
    }

    return summary;
  } finally {
    running = false;
  }
}

function startWorker() {
  if (timer) return;

  const run = () => {
    tick().catch((err) => {
      console.error(`[${cfg.nodeId}] replication worker:`, err.message);
    });
  };

  // Recovery trigger: always scan pending work when the app starts.
  run();
  timer = setInterval(run, cfg.workerIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();
}

function stopWorker() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

module.exports = {
  HttpError,
  parseTripId,
  parseExpectedLastModified,
  writeLocal,
  applyEvent,
  getFlag,
  setFlag,
  targetFor,
  tick,
  startWorker,
  stopWorker,
};
