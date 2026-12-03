const express = require('express');
const cfg = require('../config');
const db = require('../db');
const repl = require('./replication_helpers');
const transport = require('./transport');

const { HttpError } = repl;
const router = express.Router();

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function idFromRequest(req) {
  if (req.params && req.params.id !== undefined) return req.params.id;
  if (req.query && req.query.trip_id !== undefined) return req.query.trip_id;
  if (req.body && req.body.trip_id !== undefined) return req.body.trip_id;
  return null;
}

/**
 * Accepts a user write at this node. If this node owns the row, the write and
 * its outbox note happen in one local transaction. Otherwise the write is
 * forwarded to the owner, with hera as the fallback.
 */
async function submit(op, tripId, fields, isolation) {
  if (op === 'insert' && (tripId === null || tripId === undefined || tripId === '')) {
    return repl.writeLocal('insert', null, fields, { isolation });
  }

  const id = repl.parseTripId(tripId);
  if (cfg.ownsRow(cfg.nodeId, id)) {
    return repl.writeLocal(op, id, fields, { isolation });
  }

  const owner = cfg.ownerOf(id);
  const candidates = [owner, 'hera'].filter((node) => node !== cfg.nodeId);
  let lastUnreachable = null;

  for (const node of candidates) {
    try {
      const { data } = await transport.post(node, '/internal/write', {
        op,
        id,
        fields,
        isolation,
      });
      return { ...data, forwarded_from: cfg.nodeId };
    } catch (err) {
      if (!err.unreachable && err.status !== 503) {
        throw new HttpError(err.status || 502, err.message);
      }
      lastUnreachable = err;
    }
  }

  throw new HttpError(
    503,
    `Neither ${owner} nor hera is available; write not accepted (${lastUnreachable?.message || 'no route'})`
  );
}

async function insertRecord(req, res) {
  const { trip_id: tripId, isolation, ...fields } = req.body || {};
  const result = await submit('insert', tripId ?? null, fields, isolation);
  res.status(201).json(result);
}

async function updateRecord(req, res) {
  const { isolation, trip_id: bodyTripId, ...fields } = req.body || {};
  const result = await submit('update', idFromRequest(req) ?? bodyTripId, fields, isolation);
  res.json(result);
}

async function deleteRecord(req, res) {
  const result = await submit('delete', idFromRequest(req), {}, req.query?.isolation || req.body?.isolation);
  res.json(result);
}

async function readRecord(req, res) {
  const id = repl.parseTripId(idFromRequest(req));
  const localOwner = cfg.ownsRow(cfg.nodeId, id);

  // Fast path: this node holds the record. A local tombstone is authoritative:
  // never fall through and resurrect a stale live copy from another node.
  if (localOwner) {
    const [row] = await db.query('SELECT * FROM trips WHERE trip_id = ?', [id]);
    if (row) {
      if (Number(row.is_deleted) !== 0) throw new HttpError(404, `Trip ${id} not found`);
      return res.json({ node: cfg.nodeId, served_by: cfg.nodeId, row });
    }
    // The owner can be missing a row that was just written elsewhere and has
    // not replicated yet. Fall through and ask hera before answering 404.
  }

  const candidates = [cfg.ownerOf(id), 'hera'].filter((node) => node !== cfg.nodeId);
  let sawNotFound = false;
  let lastError = null;

  for (const node of candidates) {
    try {
      const { status, data } = await transport.get(node, `/api/trips/${id}`);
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
  throw new HttpError(
    503,
    `No node holding trip ${id} is reachable (${lastError?.message || 'no route'})`
  );
}

async function outbox(req, res) {
  const status = req.query.status === 'APPLIED'
    ? 'APPLIED'
    : req.query.status === 'ALL' ? null : 'PENDING';
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 500));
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
  for (const name of ['block_inbound', 'block_outbound']) {
    if (typeof req.body?.[name] === 'boolean') await repl.setFlag(name, req.body[name]);
  }
  await getNodeState(req, res);
}

async function flush(req, res) {
  res.json({ node: cfg.nodeId, ...(await repl.tick({ force: true })) });
}

async function receiveEvent(req, res) {
  const status = await repl.applyEvent(req.body);
  res.json({ node: cfg.nodeId, status });
}

async function receiveWrite(req, res) {
  const { op, id, fields, isolation } = req.body || {};
  const result = await repl.writeLocal(op, id ?? null, fields || {}, { isolation });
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
