const express = require('express');
const cfg = require('../config');
const db = require('../db');
const repl = require('./replication_helpers');
const transport = require('./transport');
const { wrap, isDatabaseUnavailable } = require('./controller_utils');

const { HttpError } = repl;
const router = express.Router();

function idFromRequest(req) {
  if (req.params && req.params.id !== undefined) return req.params.id;
  if (req.query && req.query.trip_id !== undefined) return req.query.trip_id;
  if (req.body && req.body.trip_id !== undefined) return req.body.trip_id;
  return null;
}

/**
 * Accepts a user write at this node.
 *
 * Blind writes keep the availability-first behavior: accept locally if this
 * node stores the row, otherwise forward to the owner and fall back to hera so
 * a queued note can be delivered after recovery.
 *
 * Version-checked writes go to the row's parity owner first. If that node or
 * its database is unavailable, Hera can accept the same version-checked write
 * and queue it for the owner to apply after recovery.
 */
function isOwnerUnavailable(err) {
  return Boolean(err && err.unreachable) || isDatabaseUnavailable(err);
}

async function writeThroughHera(op, id, fields, isolation, expected, failedNode) {
  const fallbackFrom = failedNode || cfg.nodeId;

  try {
    if (cfg.nodeId === 'hera') {
      const data = await repl.writeLocal(op, id, fields, {
        isolation,
        expectedLastModified: expected,
      });
      return { ...data, handled_by: 'hera', fallback_from: fallbackFrom };
    }

    const body = { op, id, fields, isolation };
    if (expected !== undefined) body.expected_last_modified = expected;
    const { data } = await transport.post('hera', '/internal/write', body);
    return {
      ...data,
      forwarded_from: cfg.nodeId,
      fallback_from: fallbackFrom,
    };
  } catch (err) {
    if ([400, 404, 409, 422].includes(err.status)) {
      throw new HttpError(err.status, err.message, {
        expected_last_modified: err.expected_last_modified,
        current_last_modified: err.current_last_modified,
      });
    }
    throw new HttpError(
      503,
      `Could not save through Hera after ${fallbackFrom} became unavailable (${err.message})`,
    );
  }
}

async function writeThroughShard(op, id, fields, isolation, expected, failedNode, owner) {
  const target = owner === 'artemis' || owner === 'athena' ? owner : 'artemis';
  const fallbackFrom = failedNode || 'hera';
  const body = { op, id, fields, isolation };
  if (expected !== undefined) body.expected_last_modified = expected;

  try {
    const { data } = await transport.post(target, '/internal/write', body);
    return {
      ...data,
      forwarded_from: cfg.nodeId,
      fallback_from: fallbackFrom,
    };
  } catch (err) {
    if ([400, 404, 409, 422].includes(err.status)) {
      throw new HttpError(err.status, err.message, {
        expected_last_modified: err.expected_last_modified,
        current_last_modified: err.current_last_modified,
      });
    }
    throw new HttpError(
      503,
      `Could not save through ${target} after ${fallbackFrom} became unavailable (${err.message})`,
    );
  }
}

async function writeLocallyOrFallback(op, id, fields, isolation, expected, owner) {
  try {
    return await repl.writeLocal(op, id, fields, {
      isolation,
      expectedLastModified: expected,
    });
  } catch (err) {
    if (isDatabaseUnavailable(err)) {
      if (cfg.nodeId === 'hera') {
        return writeThroughShard(op, id, fields, isolation, expected, 'hera', owner);
      }
      return writeThroughHera(op, id, fields, isolation, expected, owner);
    }
    throw err;
  }
}

async function submit(op, tripId, fields, isolation, expectedLastModified) {
  const expected = repl.parseExpectedLastModified(expectedLastModified);

  if (op === 'insert' && (tripId === null || tripId === undefined || tripId === '')) {
    return writeLocallyOrFallback('insert', null, fields, isolation, undefined, cfg.nodeId);
  }

  const id = repl.parseTripId(tripId);
  const owner = cfg.ownerOf(id);

  if (expected !== undefined) {
    if (cfg.nodeId === owner) {
      return writeLocallyOrFallback(op, id, fields, isolation, expected, owner);
    }

    try {
      const { data } = await transport.post(owner, '/internal/write', {
        op,
        id,
        fields,
        isolation,
        expected_last_modified: expected,
      });
      return { ...data, forwarded_from: cfg.nodeId };
    } catch (err) {
      if (isOwnerUnavailable(err)) {
        return writeThroughHera(op, id, fields, isolation, expected, owner);
      }
      throw new HttpError(err.status || 502, err.message);
    }
  }

  if (cfg.ownsRow(cfg.nodeId, id)) {
    return writeLocallyOrFallback(op, id, fields, isolation, undefined, owner);
  }

  // Try the shard owner first. Blind writes can fall back to Hera.
  const candidates = [];
  if (owner !== cfg.nodeId) candidates.push(owner);
  if (cfg.nodeId !== 'hera') candidates.push('hera');
  let lastUnreachable = null;

  for (const node of candidates) {
    try {
      const { data } = await transport.post(node, '/internal/write', {
        op,
        id,
        fields,
        isolation,
      });
      const fallback = node === 'hera' && owner !== cfg.nodeId
        ? { fallback_from: owner }
        : {};
      return { ...data, forwarded_from: cfg.nodeId, ...fallback };
    } catch (err) {
      if (!err.unreachable && err.status !== 503 && !isDatabaseUnavailable(err)) {
        throw new HttpError(err.status || 502, err.message);
      }
      lastUnreachable = err;
    }
  }

  let reason = 'no route';
  if (lastUnreachable && lastUnreachable.message) reason = lastUnreachable.message;
  throw new HttpError(503, `Neither ${owner} nor hera is available; write not accepted (${reason})`);
}

async function insertRecord(req, res) {
  const body = req.body || {};
  const tripId = body.trip_id;
  const isolation = body.isolation;
  const fields = { ...body };
  delete fields.trip_id;
  delete fields.isolation;
  const result = await submit('insert', tripId ?? null, fields, isolation);
  res.status(201).json(result);
}

async function updateRecord(req, res) {
  const {
    isolation,
    trip_id: bodyTripId,
    expected_last_modified: expectedLastModified,
    ...fields
  } = req.body || {};
  const result = await submit(
    'update',
    idFromRequest(req) ?? bodyTripId,
    fields,
    isolation,
    expectedLastModified
  );
  res.json(result);
}

async function deleteRecord(req, res) {
  const query = req.query || {};
  const body = req.body || {};
  let expectedLastModified = query.expected_last_modified;
  if (expectedLastModified === undefined || expectedLastModified === null) {
    expectedLastModified = body.expected_last_modified;
  }

  let isolation = query.isolation;
  if (!isolation) isolation = body.isolation;
  const result = await submit(
    'delete',
    idFromRequest(req),
    {},
    isolation,
    expectedLastModified
  );
  res.json(result);
}

// A read can optionally run in a transaction at the requested isolation level.
// A single SELECT returns the same row at every level, but running the lab this
// way proves the configured level is accepted and propagated to the reader.
async function readLocalRow(id, isolation) {
  if (!isolation) {
    const rows = await db.query('SELECT * FROM trips WHERE trip_id = ?', [id]);
    return rows[0] || null;
  }
  return db.withTransaction(async (conn) => {
    const [rows] = await conn.query('SELECT * FROM trips WHERE trip_id = ?', [id]);
    return rows[0] || null;
  }, { isolation });
}

async function readFromShard(res, id, isolation) {
  const owner = cfg.ownerOf(id);
  let path = `/api/trips/${id}`;
  if (isolation) path += `?isolation=${encodeURIComponent(String(isolation))}`;

  try {
    const { data } = await transport.get(owner, path);
    return res.json({
      ...data,
      node: cfg.nodeId,
      served_by: data.served_by || owner,
      fallback_from: 'hera',
    });
  } catch (err) {
    if (err.status === 404) throw new HttpError(404, `Trip ${id} not found`);
    throw new HttpError(503, `Hera's database is unavailable and ${owner} could not serve trip ${id} (${err.message})`);
  }
}

async function readRecord(req, res) {
  const id = repl.parseTripId(idFromRequest(req));
  const query = req.query || {};
  const isolation = query.isolation;
  const localOwner = cfg.ownsRow(cfg.nodeId, id);

  // Fast path: this node holds the record. A local tombstone is authoritative:
  // never fall through and resurrect a stale live copy from another node.
  if (localOwner) {
    let row;
    try {
      row = await readLocalRow(id, isolation);
    } catch (err) {
      if (cfg.nodeId === 'hera' && isDatabaseUnavailable(err)) {
        return readFromShard(res, id, isolation);
      }
      throw err;
    }
    if (row) {
      if (Number(row.is_deleted) !== 0) throw new HttpError(404, `Trip ${id} not found`);
      return res.json({
        node: cfg.nodeId,
        served_by: cfg.nodeId,
        row,
        sql_statement: 'SELECT * FROM trips WHERE trip_id = ?',
        sql_parameters: [id],
      });
    }
    // The owner can be missing a row that was just written elsewhere and has
    // not replicated yet. Fall through and ask hera before answering 404.
  }

  // Try the owner first, then Hera's full copy.
  const candidates = [];
  const owner = cfg.ownerOf(id);
  if (owner !== cfg.nodeId) candidates.push(owner);
  if (cfg.nodeId !== 'hera') candidates.push('hera');

  let suffix = '';
  if (isolation) suffix = `?isolation=${encodeURIComponent(String(isolation))}`;
  let sawNotFound = false;
  let lastError = null;

  for (const node of candidates) {
    try {
      const { status, data } = await transport.get(node, `/api/trips/${id}${suffix}`);
      return res.status(status).json({
        ...data,
        node: cfg.nodeId,
        served_by: data.served_by || node,
      });
    } catch (err) {
      if (err.status === 404) {
        sawNotFound = true;
        continue;
      }
      if (!err.unreachable && err.status !== 503) throw err;
      lastError = err;
    }
  }

  if (localOwner || sawNotFound) throw new HttpError(404, `Trip ${id} not found`);
  let reason = 'no route';
  if (lastError && lastError.message) reason = lastError.message;
  throw new HttpError(503, `No node holding trip ${id} is reachable (${reason})`);
}

async function outbox(req, res) {
  const query = req.query || {};
  let status = 'PENDING';
  if (query.status === 'APPLIED') status = 'APPLIED';
  if (query.status === 'ALL') status = null;

  const requestedLimit = Number(query.limit) || 50;
  const limit = Math.max(1, Math.min(requestedLimit, 500));
  const rows = await db.query(
    `SELECT note_id, origin_node, operation, trip_id, target_node, status, attempts,
            last_error, created_at, applied_at
     FROM outbox ${status ? 'WHERE status = ?' : ''}
     ORDER BY note_id DESC LIMIT ?`,
    status ? [status, limit] : [limit]
  );
  res.json({ node: cfg.nodeId, rows });
}

async function getNodeState(req, res) {
  res.json({
    node: cfg.nodeId,
    block_inbound: await repl.getFlag('block_inbound'),
    block_outbound: await repl.getFlag('block_outbound'),
  });
}

async function setNodeState(req, res) {
  const body = req.body || {};
  for (const name of ['block_inbound', 'block_outbound']) {
    if (typeof body[name] === 'boolean') await repl.setFlag(name, body[name]);
  }
  await getNodeState(req, res);
}

async function flush(req, res) {
  const result = await repl.tick({ force: true });
  res.json({ node: cfg.nodeId, ...result });
}

async function receiveEvent(req, res) {
  const status = await repl.applyEvent(req.body);
  res.json({ node: cfg.nodeId, status });
}

async function receiveWrite(req, res) {
  const body = req.body || {};
  const expectedLastModified = body.expected_last_modified;
  const fields = body.fields || {};
  const id = body.id === undefined ? null : body.id;
  const result = await repl.writeLocal(body.op, id, fields, {
    isolation: body.isolation,
    expectedLastModified,
  });
  res.json({ ...result, handled_by: cfg.nodeId });
}

// Public API for trip writes and reads.
router.post('/api/trips', wrap(insertRecord));
router.put('/api/trips/:id', wrap(updateRecord));
router.delete('/api/trips/:id', wrap(deleteRecord));
router.get('/api/trips/:id', wrap(readRecord));

// Operational/debug endpoints.
router.get('/api/outbox', wrap(outbox));
router.get('/api/node-state', wrap(getNodeState));
router.post('/api/node-state', wrap(setNodeState));
router.post('/api/replication/flush', wrap(flush));

// Internal traffic must be authenticated and can be paused for failure tests.
router.use('/internal', wrap(async (req, res, next) => {
  if (req.get('x-internal-token') !== cfg.internalToken) {
    throw new HttpError(403, 'Bad internal token');
  }
  if (await repl.getFlag('block_inbound')) {
    throw new HttpError(503, `${cfg.nodeId} is not accepting traffic (block_inbound)`);
  }
  next();
}));

router.post('/internal/replicate', wrap(receiveEvent));
router.post('/internal/write', wrap(receiveWrite));

module.exports = {
  router,
  wrap,
  HttpError,
  submit,
  insertRecord,
  updateRecord,
  deleteRecord,
  readRecord,
};
