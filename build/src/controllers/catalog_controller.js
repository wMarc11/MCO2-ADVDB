// Trip listings and cluster status endpoints.
// Any node can list all trips. Hera serves its full copy when available; a
// shard can combine results from Artemis and Athena if Hera is unavailable.
// `served_by` is kept in the API response for troubleshooting, but the Records
// page hides it so the cluster looks like one database to the user.
const express = require('express');
const cfg = require('../config');
const db = require('../db');
const transport = require('./transport');
const repl = require('./replication_helpers');
const { wrap, isDatabaseUnavailable } = require('./controller_utils');

const { HttpError } = repl;
const router = express.Router();
const NODES = cfg.nodes;

const LIST_COLUMNS = `trip_id, vendor_name, tpep_pickup_datetime, tpep_dropoff_datetime,
  trip_distance, total_amount, last_modified, last_origin, is_deleted`;

function toNumber(value) {
  if (value === undefined || value === null) return null;
  if (String(value).trim() === '') return null;

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

function toText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function filtersFrom(query = {}) {
  const parsedLimit = toNumber(query.limit);
  const parsedOffset = toNumber(query.offset);
  let limit = 25;
  let offset = 0;

  if (Number.isInteger(parsedLimit)) limit = parsedLimit;
  if (Number.isInteger(parsedOffset)) offset = parsedOffset;

  if (limit < 1) limit = 1;
  if (limit > 200) limit = 200;
  if (offset < 0) offset = 0;

  const includeDeletedText = toText(query.include_deleted).toLowerCase();
  const includeDeleted = ['1', 'true', 'yes'].includes(includeDeletedText);

  return {
    q: toText(query.q),
    vendor: toText(query.vendor),
    min_amount: toNumber(query.min_amount),
    max_amount: toNumber(query.max_amount),
    from: toText(query.from),
    to: toText(query.to),
    include_deleted: includeDeleted,
    limit,
    offset,
  };
}

function whereClause(filters) {
  // Add only the filters the user supplied. Values go in params, not SQL text.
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
    let startTime = filters.from;
    if (startTime.length === 10) startTime = `${startTime} 00:00:00`;
    params.push(startTime);
  }
  if (filters.to) {
    parts.push('tpep_pickup_datetime <= ?');
    let endTime = filters.to;
    if (endTime.length === 10) endTime = `${endTime} 23:59:59`;
    params.push(endTime);
  }

  let sql = '';
  if (parts.length > 0) sql = `WHERE ${parts.join(' AND ')}`;
  return { sql, params };
}

async function queryLocal(filters, limit = filters.limit, offset = filters.offset) {
  const { sql, params } = whereClause(filters);
  // Count all matches separately from fetching one page.
  const countRows = await db.query(`SELECT COUNT(*) AS total FROM trips ${sql}`, params);
  const counted = countRows[0];
  const rowParams = params.concat([limit, offset]);
  const rows = await db.query(
    `SELECT ${LIST_COLUMNS} FROM trips ${sql} ORDER BY trip_id LIMIT ? OFFSET ?`,
    rowParams
  );
  const total = Number(counted.total) || 0;
  return { total, rows };
}

function queryString(query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  return params.toString();
}

// Return only this node's local rows. Cluster-wide listings use this endpoint
// to collect and combine pages from the two shards.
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

async function clusterTrips(req, res) {
  const filters = filtersFrom(req.query);
  let readFromShards = false;
  let heraUnavailable = false;

  if (cfg.nodeId === 'hera') {
    // Hera can answer requests while inbound replication is blocked, but its
    // copy may be stale. Use the shards until replication resumes.
    try {
      readFromShards = await repl.getFlag('block_inbound');
    } catch (err) {
      if (!isDatabaseUnavailable(err)) throw err;
      readFromShards = true;
      heraUnavailable = true;
    }
  } else {
    // Check Hera's replication flag directly. Its listing endpoint can still
    // return rows even when inbound replication is blocked.
    try {
      const { data: state } = await transport.get('hera', '/api/node-state');
      readFromShards = Boolean(state.block_inbound);
    } catch (_) {
      readFromShards = true;
      heraUnavailable = true;
    }
  }

  if (!readFromShards && cfg.nodeId === 'hera') {
    try {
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
    } catch (err) {
      if (!isDatabaseUnavailable(err)) throw err;
      readFromShards = true;
      heraUnavailable = true;
    }
  }

  // Use Hera's full copy when it is accepting replication.
  if (!readFromShards) {
    try {
      const { data } = await transport.get('hera', `/api/local/trips?${queryString(req.query)}`);
      return res.json({ ...data, node: cfg.nodeId, served_by: 'hera', source: 'coordinator' });
    } catch (_) {
      readFromShards = true;
    }
  }

  // Fetch enough rows from both shards to build the requested page. Each
  // local request is capped at 200 rows, so a large page may need more than
  // one request. The count query still reports the full matching total.
  async function shardPage(node) {
    const neededRows = filters.offset + filters.limit;
    const rows = [];
    let total = 0;
    do {
      const batchOffset = rows.length;
      const remainingRows = neededRows - rows.length;
      const batchLimit = Math.min(200, Math.max(remainingRows, 1));
      const { data } = await transport.get(node, `/api/local/trips?${queryString({
        ...req.query,
        limit: batchLimit,
        offset: batchOffset,
      })}`);
      total = Number(data.total) || 0;
      const batchRows = data.rows || [];
      rows.push(...batchRows);
      if (batchRows.length === 0) break;
      if (rows.length >= total) break;
      if (rows.length >= neededRows) break;
    } while (true);
    return { rows: rows.slice(0, neededRows), total };
  }

  const shardNodes = ['artemis', 'athena'];
  const settled = await Promise.allSettled(shardNodes.map(shardPage));

  let shardFailed = false;
  for (const result of settled) {
    if (result.status === 'rejected') shardFailed = true;
  }
  if (shardFailed) {
    throw new HttpError(503, 'Neither the coordinator nor both shards are reachable for a full listing');
  }

  const rows = [];
  let total = 0;
  for (const result of settled) {
    const shardPageResult = result.value;
    total += shardPageResult.total;
    for (const row of shardPageResult.rows) rows.push(row);
  }
  rows.sort((left, right) => Number(left.trip_id) - Number(right.trip_id));

  res.json({
    node: cfg.nodeId,
    served_by: 'shards',
    source: 'shards',
    ...(heraUnavailable ? { fallback_from: 'hera' } : {}),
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

  const stats = {};
  for (const [key, value] of Object.entries(row)) {
    stats[key] = Number(value) || 0;
  }
  return stats;
}

function check(name, pass, detail) {
  return { name, pass: Boolean(pass), detail };
}

async function clusterSummaryData() {
  // Ask every node for its local totals. An unreachable node is reported in
  // the response so the remaining nodes' results are still useful.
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
  const heraReached = Boolean(hera && hera.reached);
  const artemisReached = Boolean(artemis && artemis.reached);
  const athenaReached = Boolean(athena && athena.reached);
  const reachedAll = heraReached && artemisReached && athenaReached;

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

  let verdict = 'UNKNOWN';
  if (reachedAll) {
    if (checks.every((item) => item.pass)) verdict = 'CONSISTENT';
    else verdict = 'INCONSISTENT';
  }

  return {
    node: cfg.nodeId,
    generated_at: new Date().toISOString(),
    nodes,
    checks,
    verdict,
  };
}

// Cluster state and replication endpoints.

async function clusterFlags(req, res) {
  // Return state for every node, including which nodes could not be reached.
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

async function setClusterFlag(req, res) {
  const body = req.body || {};
  const node = body.node;
  if (!NODES.includes(node)) throw new HttpError(400, `node must be one of: ${NODES.join(', ')}`);

  const flags = {};
  for (const name of ['block_inbound', 'block_outbound']) {
    if (typeof body[name] === 'boolean') flags[name] = body[name];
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
  let filter = status;
  if (status === 'ALL') filter = null;

  let where = '';
  let params = [limit];
  if (filter) {
    where = 'WHERE status = ?';
    params = [filter, limit];
  }

  return db.query(
    `SELECT note_id, origin_node, operation, trip_id, target_node, status, attempts,
            last_error, created_at, applied_at
     FROM outbox ${where}
     ORDER BY note_id DESC LIMIT ?`,
    params
  );
}

async function nodeOutbox(node, status, limit) {
  if (node === cfg.nodeId) {
    return localOutbox(status, limit);
  }
  const { data } = await transport.get(
    node,
    `/api/outbox?status=${encodeURIComponent(status)}&limit=${limit}`
  );
  return data.rows || [];
}

async function clusterOutbox(req, res) {
  const requested = toText(req.query.status).toUpperCase();
  let status = 'ALL';
  if (['ALL', 'PENDING', 'APPLIED'].includes(requested)) status = requested;

  let limit = Number(req.query.limit) || 20;
  if (limit < 1) limit = 1;
  if (limit > 200) limit = 200;

  // Load the requested page and pending count for each node in parallel.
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
  let pendingTotal = 0;
  for (const entry of Object.values(nodes)) {
    pendingTotal += entry.pending || 0;
  }
  res.json({
    node: cfg.nodeId,
    nodes,
    pending_total: pendingTotal,
  });
}

async function flushAll(req, res) {
  // Ask each node to deliver its pending replication notes now.
  const results = await Promise.all(NODES.map(async (node) => {
    try {
      if (node === cfg.nodeId) {
        const result = await repl.tick({ force: true });
        return [node, result];
      }
      const { data } = await transport.post(node, '/api/replication/flush', {});
      return [node, data];
    } catch (err) {
      return [node, { error: err.message }];
    }
  }));
  res.json({ node: cfg.nodeId, results: Object.fromEntries(results) });
}

router.get('/api/local/trips', wrap(localTrips));
router.get('/api/local/stats', wrap(async (req, res) => {
  res.json({ node: cfg.nodeId, stats: await localStats() });
}));

router.get('/api/trips', wrap(clusterTrips));

router.get('/api/cluster/summary', wrap(async (req, res) => {
  res.json(await clusterSummaryData());
}));
router.get('/api/cluster/flags', wrap(clusterFlags));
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
