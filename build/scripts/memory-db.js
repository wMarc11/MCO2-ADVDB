// In-memory stand-in for src/db.js, used only by scripts/test-cluster.js.
// Each server process gets its own store, so the three nodes are independent
// just like three separate MySQL databases.
let state = freshState();

function freshState() {
  return {
    trips: new Map(),
    outbox: new Map(),
    receipts: new Set(),
    nodeState: new Map(),
    noteSeq: 1,
  };
}

function nowString() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function cloneRow(row) {
  return { ...row };
}

function cloneNote(note) {
  return { ...note };
}

function upsertTrip(values) {
  const [id, vendor, pickup, dropoff, distance, amount, modified, origin, deleted] = values;
  state.trips.set(Number(id), {
    trip_id: Number(id),
    vendor_name: vendor,
    tpep_pickup_datetime: pickup,
    tpep_dropoff_datetime: dropoff,
    trip_distance: distance,
    total_amount: amount,
    last_modified: modified,
    last_origin: origin,
    is_deleted: deleted,
  });
}

function runQuery(sql, params = []) {
  const s = String(sql).replace(/\s+/g, ' ').trim();

  // ---- trips ----
  if (s === 'SELECT * FROM trips WHERE trip_id = ?') {
    const row = state.trips.get(Number(params[0]));
    return [row ? [cloneRow(row)] : []];
  }
  if (s === 'SELECT * FROM trips WHERE trip_id = ? FOR UPDATE') {
    const row = state.trips.get(Number(params[0]));
    return [row ? [cloneRow(row)] : []];
  }
  if (s === 'SELECT trip_id FROM trips WHERE trip_id = ?') {
    const id = Number(params[0]);
    return [state.trips.has(id) ? [{ trip_id: id }] : []];
  }
  if (s === 'SELECT * FROM trips WHERE trip_id = ? AND is_deleted = 0') {
    const row = state.trips.get(Number(params[0]));
    return [row && Number(row.is_deleted) === 0 ? [cloneRow(row)] : []];
  }
  if (s === 'SELECT * FROM trips WHERE is_deleted = 0 ORDER BY trip_id LIMIT ?') {
    const limit = Number(params[0]);
    const rows = [...state.trips.values()]
      .filter((row) => Number(row.is_deleted) === 0)
      .sort((a, b) => a.trip_id - b.trip_id)
      .slice(0, limit)
      .map(cloneRow);
    return [rows];
  }
  if (s === 'SELECT COUNT(*) AS row_count, COALESCE(SUM(total_amount), 0) AS total_amount FROM trips WHERE is_deleted = 0') {
    const live = [...state.trips.values()].filter((row) => Number(row.is_deleted) === 0);
    const total = live.reduce((sum, row) => sum + Number(row.total_amount), 0);
    return [[{ row_count: live.length, total_amount: total }]];
  }
  if (s.startsWith('INSERT INTO trips') && s.includes('VALUES ?')) {
    const rows = params[0];
    for (const row of rows) {
      const [id, vendor, pickup, dropoff, distance, amount] = row;
      upsertTrip([id, vendor, pickup, dropoff, distance, amount, 0, 'seed', 0]);
    }
    return [{ affectedRows: rows.length }];
  }
  if (s.startsWith('INSERT INTO trips')) {
    upsertTrip(params);
    return [{ affectedRows: 1 }];
  }

  // ---- outbox ----
  if (s.startsWith('INSERT INTO outbox')) {
    const [origin, operation, tripId, payload, target] = params;
    const noteId = state.noteSeq++;
    state.outbox.set(noteId, {
      note_id: noteId,
      origin_node: origin,
      operation,
      trip_id: Number(tripId),
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      target_node: target,
      status: 'PENDING',
      attempts: 0,
      last_error: null,
      created_at: nowString(),
      applied_at: null,
    });
    return [{ insertId: noteId, affectedRows: 1 }];
  }
  if (s === "SELECT DISTINCT target_node FROM outbox WHERE status = 'PENDING'") {
    const targets = new Set(
      [...state.outbox.values()]
        .filter((note) => note.status === 'PENDING')
        .map((note) => note.target_node)
    );
    return [[...targets].map((target_node) => ({ target_node }))];
  }
  if (s === "SELECT * FROM outbox WHERE status = 'PENDING' AND target_node = ? ORDER BY note_id LIMIT ?") {
    const target = params[0];
    const limit = Number(params[1]);
    const notes = [...state.outbox.values()]
      .filter((note) => note.status === 'PENDING' && note.target_node === target)
      .sort((a, b) => a.note_id - b.note_id)
      .slice(0, limit)
      .map(cloneNote);
    return [notes];
  }
  if (s === "UPDATE outbox SET status = 'APPLIED', applied_at = NOW(), last_error = NULL WHERE note_id = ?") {
    const note = state.outbox.get(Number(params[0]));
    if (note) {
      note.status = 'APPLIED';
      note.applied_at = nowString();
      note.last_error = null;
    }
    return [{ affectedRows: note ? 1 : 0 }];
  }
  if (s === 'UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE note_id = ?') {
    const note = state.outbox.get(Number(params[1]));
    if (note) {
      note.attempts += 1;
      note.last_error = params[0];
    }
    return [{ affectedRows: note ? 1 : 0 }];
  }
  if (s.startsWith('SELECT note_id, origin_node, operation, trip_id, target_node, status, attempts, last_error, created_at, applied_at FROM outbox')) {
    let notes = [...state.outbox.values()];
    if (s.includes('WHERE status = ?')) {
      notes = notes.filter((note) => note.status === params[0]);
    }
    const limit = Number(params[params.length - 1]);
    notes = notes
      .sort((a, b) => b.note_id - a.note_id)
      .slice(0, limit)
      .map((note) => ({
        note_id: note.note_id,
        origin_node: note.origin_node,
        operation: note.operation,
        trip_id: note.trip_id,
        target_node: note.target_node,
        status: note.status,
        attempts: note.attempts,
        last_error: note.last_error,
        created_at: note.created_at,
        applied_at: note.applied_at,
      }));
    return [notes];
  }

  // ---- replication log ----
  if (s.startsWith('INSERT INTO replication_log')) {
    const key = `${params[0]}:${params[1]}`;
    if (state.receipts.has(key)) {
      const err = new Error('Duplicate entry');
      err.code = 'ER_DUP_ENTRY';
      throw err;
    }
    state.receipts.add(key);
    return [{ affectedRows: 1 }];
  }

  // ---- node state ----
  if (s === "SELECT value FROM node_state WHERE name = 'next_id' FOR UPDATE") {
    return [state.nodeState.has('next_id') ? [{ value: state.nodeState.get('next_id') }] : []];
  }
  if (s === 'SELECT value FROM node_state WHERE name = ?') {
    const value = state.nodeState.get(params[0]);
    return [value === undefined ? [] : [{ value }]];
  }
  if (s.startsWith('INSERT IGNORE INTO node_state')) {
    // The query is: INSERT IGNORE ... VALUES ('next_id', ?)
    const value = params[0];
    if (!state.nodeState.has('next_id')) state.nodeState.set('next_id', String(value));
    return [{ affectedRows: 1 }];
  }
  if (s.startsWith('INSERT INTO node_state')) {
    state.nodeState.set(params[0], String(params[1]));
    return [{ affectedRows: 1 }];
  }
  if (s.startsWith("UPDATE node_state SET value = ? WHERE name = 'next_id'")) {
    state.nodeState.set('next_id', String(params[0]));
    return [{ affectedRows: 1 }];
  }

  throw new Error(`Unhandled SQL in memory DB: ${s}`);
}

const conn = {
  query: (sql, params) => Promise.resolve(runQuery(sql, params)),
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
};

async function query(sql, params = []) {
  const [rows] = runQuery(sql, params);
  return rows;
}

// Serialize transactions per node. Real MySQL gets this from row locks
// (SELECT ... FOR UPDATE); the in-memory store has no locks, so a simple queue
// makes OCC tests deterministic instead of letting two writes read the same
// version and both "succeed".
let transactionChain = Promise.resolve();

function withTransaction(fn) {
  const run = transactionChain.then(async () => {
    const before = structuredClone(state);
    try {
      return await fn(conn);
    } catch (err) {
      state = before;
      throw err;
    }
  });

  // Keep the queue moving even when this transaction rolls back.
  transactionChain = run.then(() => undefined, () => undefined);
  return run;
}

const pool = {
  query: (sql, params) => Promise.resolve(runQuery(sql, params)),
};

module.exports = { pool, query, withTransaction };
