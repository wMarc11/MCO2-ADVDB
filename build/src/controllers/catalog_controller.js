// Cluster-aware record listing/search and cluster inspection.
//
// Any node can serve the full dataset:
//   - hera holds the full replica, so it answers locally;
//   - a shard asks hera, and falls back to the union of the two shards if hera
//     is unreachable (the fragments are disjoint and together hold every row).
//
// `served_by` is returned for the diagnostics tab only. The Records UI does not
// show it, because the client is supposed to see one transparent database.
const express = require('express');
const cfg = require('../config');
const db = require('../db');
const transport = require('./transport');
const repl = require('./replication_helpers');

const { HttpError } = repl;
const router = express.Router();
const NODES = cfg.nodes;

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const LIST_COLUMNS = `trip_id, vendor_name, tpep_pickup_datetime, tpep_dropoff_datetime,
  trip_distance, total_amount, last_modified, last_origin, is_deleted`;

function toNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toText(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function filtersFrom(query = {}) {
  const limit = toNumber(query.limit);
  const offset = toNumber(query.offset);
  return {
    q: toText(query.q),
    vendor: toText(query.vendor),
    min_amount: toNumber(query.min_amount),
    max_amount: toNumber(query.max_amount),
    from: toText(query.from),
    to: toText(query.to),
    include_deleted: ['1', 'true', 'yes'].includes(toText(query.include_deleted).toLowerCase()),
    limit: Math.min(Math.max(Number.isInteger(limit) ? limit : 25, 1), 200),
    offset: Math.max(Number.isInteger(offset) ? offset : 0, 0),
  };
}

function whereClause(filters) {
  const parts = [];
  const params = [];

  if (!filters.include_deleted) parts.push('is_deleted = 0');
  if (filters.q) {
    parts.push('(vendor_name LIKE ? OR CAST(trip_id AS CHAR) LIKE ?)');
    params.push(`%${filters.q}%`, `%${filters.q}%`);
  }
  if (filters.vendor) {
    parts.push('vendor_name = ?');
    params.push(filters.vendor);
  }
  if (filters.min_amount !== null) {
    parts.push('total_amount >= ?');
    params.push(filters.min_amount);
  }
  if (filters.max_amount !== null) {
    parts.push('total_amount <= ?');
    params.push(filters.max_amount);
  }
  if (filters.from) {
    parts.push('tpep_pickup_datetime >= ?');
    params.push(filters.from.length === 10 ? `${filters.from} 00:00:00` : filters.from);
  }
  if (filters.to) {
    parts.push('tpep_pickup_datetime <= ?');
    params.push(filters.to.length === 10 ? `${filters.to} 23:59:59` : filters.to);
  }

  return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
}

async function queryLocal(filters, limit = filters.limit, offset = filters.offset) {
  const { sql, params } = whereClause(filters);
  const [counted] = await db.query(`SELECT COUNT(*) AS total FROM trips ${sql}`, params);
  const rows = await db.query(
    `SELECT ${LIST_COLUMNS} FROM trips ${sql} ORDER BY trip_id LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );
  return { total: Number(counted.total) || 0, rows };
}

function queryString(query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  return params.toString();
}

// Strictly local: this node's own MySQL rows. Used by the Cluster tab and as
// the shard fallback for the cluster-wide listing.
async function localTrips(req, res) {
  const filters = filtersFrom(req.query);
  const { total, rows } = await queryLocal(filters);
  res.json({
    node: cfg.nodeId,
    served_by: cfg.nodeId,
    source: 'local',
    total,
    limit: filters.limit,
    offset: filters.offset,
    rows,
  });
}

async function localTripById(tripId) {
  const rows = await db.query(
    'SELECT trip_id, total_amount, last_modified, last_origin, is_deleted FROM trips WHERE trip_id = ?',
    [tripId]
  );
  return rows[0] || null;
}

async function localTrip(req, res) {
  const tripId = Number(req.params.id);
  if (!Number.isSafeInteger(tripId)) throw new HttpError(400, 'trip_id must be an integer');
  res.json({ node: cfg.nodeId, row: await localTripById(tripId) });
}

async function clusterTrips(req, res) {
  const filters = filtersFrom(req.query);
  let readFromShards = false;

  if (cfg.nodeId === 'hera') {
    // Hera remains reachable during an app-level inbound block, but its full
    // replica can be stale. Read the disjoint shard copies until it recovers.
    readFromShards = await repl.getFlag('block_inbound');
  } else {
    // Check Hera's inbound flag separately from its read endpoint: the public
    // listing still responds while replication traffic is being rejected.
    try {
      const { data: state } = await transport.get('hera', '/api/node-state');
      readFromShards = Boolean(state.block_inbound);
    } catch (_) {
      readFromShards = true;
    }
  }

  if (!readFromShards && cfg.nodeId === 'hera') {
    const { total, rows } = await queryLocal(filters);
    return res.json({
      node: cfg.nodeId,
      served_by: 'hera',
      source: 'local',
      total,
      limit: filters.limit,
      offset: filters.offset,
      rows,
    });
  }

  // Prefer Hera's full copy while it is accepting replication.
  if (!readFromShards) {
    try {
      const { data } = await transport.get('hera', `/api/local/trips?${queryString(req.query)}`);
      return res.json({ ...data, node: cfg.nodeId, served_by: 'hera', source: 'coordinator' });
    } catch (_) {
      readFromShards = true;
    }
  }

  // Read enough ordered rows from each shard to serve this page. Local pages
  // are capped at 200, so keep fetching batches until each shard has supplied
  // offset + limit rows (or all matching rows). The total count comes from
  // each shard's COUNT query and is not limited by the batch size.
  async function shardPage(node) {
    const needed = filters.offset + filters.limit;
    const rows = [];
    let total = 0;
    do {
      const batchOffset = rows.length;
      const batchLimit = Math.min(200, Math.max(needed - rows.length, 1));
      const { data } = await transport.get(node, `/api/local/trips?${queryString({
        ...req.query,
        limit: batchLimit,
        offset: batchOffset,
      })}`);
      total = Number(data.total) || 0;
      rows.push(...(data.rows || []));
      if (!data.rows?.length || rows.length >= total || rows.length >= needed) break;
    } while (true);
    return { rows: rows.slice(0, needed), total };
  }

  const settled = await Promise.allSettled(['artemis', 'athena'].map(shardPage));

  if (settled.some((result) => result.status === 'rejected')) {
    throw new HttpError(503, 'Neither the coordinator nor both shards are reachable for a full listing');
  }

  const shardResults = settled.map((result) => result.value);
  const rows = shardResults
    .flatMap((result) => result.rows)
    .sort((a, b) => Number(a.trip_id) - Number(b.trip_id));
  const total = shardResults.reduce((sum, result) => sum + result.total, 0);

  res.json({
    node: cfg.nodeId,
    served_by: 'shards',
    source: 'shards',
    total,
    limit: filters.limit,
    offset: filters.offset,
    rows: rows.slice(filters.offset, filters.offset + filters.limit),
  });
}

async function localStats() {
  const [row] = await db.query(
    `SELECT
       COUNT(*) AS total_rows,
       COALESCE(SUM(is_deleted = 0), 0) AS live_rows,
       COALESCE(SUM(is_deleted = 1), 0) AS deleted_rows,
       COALESCE(SUM(is_deleted = 0 AND MOD(trip_id, 2) = 0), 0) AS live_even,
       COALESCE(SUM(is_deleted = 0 AND MOD(trip_id, 2) = 1), 0) AS live_odd,
       COALESCE(SUM(CASE WHEN is_deleted = 0 THEN total_amount ELSE 0 END), 0) AS live_total
     FROM trips`
  );

  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value) || 0]));
}

function check(name, pass, detail) {
  return { name, pass: Boolean(pass), detail };
}

async function clusterSummaryData() {
  const entries = await Promise.all(NODES.map(async (node) => {
    if (node === cfg.nodeId) {
      try {
        return [node, { ...(await localStats()), reached: true }];
      } catch (err) {
        return [node, { reached: false, error: err.message }];
      }
    }
    try {
      const { data } = await transport.get(node, '/api/local/stats');
      return [node, { ...data.stats, reached: true }];
    } catch (err) {
      return [node, { reached: false, error: err.message }];
    }
  }));

  const nodes = Object.fromEntries(entries);
  const { hera, artemis, athena } = nodes;
  const reachedAll = Boolean(hera?.reached && artemis?.reached && athena?.reached);

  const checks = [];
  if (reachedAll) {
    checks.push(check(
      'hera.live_rows == artemis.live_rows + athena.live_rows',
      hera.live_rows === artemis.live_rows + athena.live_rows,
      `${hera.live_rows} = ${artemis.live_rows} + ${athena.live_rows}`
    ));
    checks.push(check(
      'hera.live_total == artemis.live_total + athena.live_total',
      Math.abs(hera.live_total - (artemis.live_total + athena.live_total)) < 0.005,
      `${hera.live_total} = ${artemis.live_total} + ${athena.live_total}`
    ));
    checks.push(check(
      'artemis holds only even trip_ids',
      artemis.live_odd === 0,
      `live odd rows on artemis: ${artemis.live_odd}`
    ));
    checks.push(check(
      'athena holds only odd trip_ids',
      athena.live_even === 0,
      `live even rows on athena: ${athena.live_even}`
    ));
    checks.push(check(
      'hera.live_even == artemis.live_even',
      hera.live_even === artemis.live_even,
      `${hera.live_even} == ${artemis.live_even}`
    ));
    checks.push(check(
      'hera.live_odd == athena.live_odd',
      hera.live_odd === athena.live_odd,
      `${hera.live_odd} == ${athena.live_odd}`
    ));
  }

  return {
    node: cfg.nodeId,
    generated_at: new Date().toISOString(),
    nodes,
    checks,
    verdict: !reachedAll ? 'UNKNOWN' : checks.every((item) => item.pass) ? 'CONSISTENT' : 'INCONSISTENT',
  };
}

// ---- cluster proxies, so the browser only ever talks to its own origin ----

async function clusterFlags(req, res) {
  const entries = await Promise.all(NODES.map(async (node) => {
    try {
      if (node === cfg.nodeId) {
        return [node, {
          reached: true,
          block_inbound: await repl.getFlag('block_inbound'),
          block_outbound: await repl.getFlag('block_outbound'),
        }];
      }
      const { data } = await transport.get(node, '/api/node-state');
      return [node, {
        reached: true,
        block_inbound: Boolean(data.block_inbound),
        block_outbound: Boolean(data.block_outbound),
      }];
    } catch (err) {
      return [node, { reached: false, error: err.message }];
    }
  }));
  res.json({ node: cfg.nodeId, nodes: Object.fromEntries(entries) });
}

async function clusterLocalTrip(req, res) {
  const node = toText(req.query.node);
  const tripId = Number(req.query.trip_id);
  if (!NODES.includes(node)) throw new HttpError(400, `node must be one of: ${NODES.join(', ')}`);
  if (!Number.isSafeInteger(tripId)) throw new HttpError(400, 'trip_id must be an integer');

  let row;
  if (node === cfg.nodeId) {
    row = await localTripById(tripId);
  } else {
    const { data } = await transport.get(node, `/api/local/trip/${tripId}`);
    row = data.row || null;
  }
  res.json({ node, trip_id: tripId, row });
}

async function setClusterFlag(req, res) {
  const { node } = req.body || {};
  if (!NODES.includes(node)) throw new HttpError(400, `node must be one of: ${NODES.join(', ')}`);

  const flags = {};
  for (const name of ['block_inbound', 'block_outbound']) {
    if (typeof req.body?.[name] === 'boolean') flags[name] = req.body[name];
  }
  if (!Object.keys(flags).length) {
    throw new HttpError(400, 'Provide block_inbound and/or block_outbound as booleans');
  }

  if (node === cfg.nodeId) {
    for (const [name, value] of Object.entries(flags)) await repl.setFlag(name, value);
  } else {
    await transport.post(node, '/api/node-state', flags);
  }

  res.json({ node, ...flags, applied: true });
}

async function localOutbox(status, limit) {
  const filter = status === 'ALL' ? null : status;
  return db.query(
    `SELECT note_id, origin_node, operation, trip_id, target_node, status, attempts,
            last_error, created_at, applied_at
     FROM outbox ${filter ? 'WHERE status = ?' : ''}
     ORDER BY note_id DESC LIMIT ?`,
    filter ? [filter, limit] : [limit]
  );
}

async function nodeOutbox(node, status, limit) {
  if (node === cfg.nodeId) return localOutbox(status, limit);
  const { data } = await transport.get(
    node,
    `/api/outbox?status=${encodeURIComponent(status)}&limit=${limit}`
  );
  return data.rows || [];
}

async function clusterOutbox(req, res) {
  const requested = toText(req.query.status).toUpperCase();
  const status = ['ALL', 'PENDING', 'APPLIED'].includes(requested) ? requested : 'ALL';
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);

  const entries = await Promise.all(NODES.map(async (node) => {
    try {
      const [page, pending] = await Promise.all([
        nodeOutbox(node, status, limit),
        nodeOutbox(node, 'PENDING', 200),
      ]);
      return [node, { reached: true, rows: page, pending: pending.length }];
    } catch (err) {
      return [node, { reached: false, rows: [], pending: 0, error: err.message }];
    }
  }));

  const nodes = Object.fromEntries(entries);
  res.json({
    node: cfg.nodeId,
    nodes,
    pending_total: Object.values(nodes).reduce((sum, entry) => sum + (entry.pending || 0), 0),
  });
}

async function flushAll(req, res) {
  const results = await Promise.all(NODES.map(async (node) => {
    try {
      if (node === cfg.nodeId) return [node, await repl.tick({ force: true })];
      const { data } = await transport.post(node, '/api/replication/flush', {});
      return [node, data];
    } catch (err) {
      return [node, { error: err.message }];
    }
  }));
  res.json({ node: cfg.nodeId, results: Object.fromEntries(results) });
}

router.get('/api/local/trips', wrap(localTrips));
router.get('/api/local/trip/:id', wrap(localTrip));
router.get('/api/local/stats', wrap(async (req, res) => {
  res.json({ node: cfg.nodeId, stats: await localStats() });
}));

router.get('/api/trips', wrap(clusterTrips));

router.get('/api/cluster/summary', wrap(async (req, res) => {
  res.json(await clusterSummaryData());
}));
router.get('/api/cluster/flags', wrap(clusterFlags));
router.get('/api/cluster/local-trip', wrap(clusterLocalTrip));
router.post('/api/cluster/flags', wrap(setClusterFlag));
router.get('/api/cluster/outbox', wrap(clusterOutbox));
router.post('/api/cluster/flush', wrap(flushAll));

module.exports = {
  router,
  wrap,
  clusterSummaryData,
  localStats,
  filtersFrom,
  whereClause,
};
