// Helpers available to every demo scenario. The scenario file (cases.js) only
// contains case logic; transport calls, snapshots, gates and convergence checks
// live here so every case records evidence in the same shape.
const { performance } = require('perf_hooks');
const cfg = require('../config');
const db = require('../db');
const transport = require('../controllers/transport');
const { NODES, DEMO_MIN_ID, DEMO_MAX_ID } = require('./contract');

const BASE_AMOUNT = 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Never throws: a scenario must keep recording evidence even if a node is down.
async function call(node, method, path, body) {
  try {
    const out = await transport.request(node, method, path, body);
    return { ok: true, status: out.status, data: out.data };
  } catch (err) {
    return {
      ok: false,
      status: err.status || (err.unreachable ? 503 : 500),
      error: err.message,
      unreachable: Boolean(err.unreachable),
    };
  }
}

const get = (node, path) => call(node, 'GET', path);

async function setFlag(node, flags) {
  const res = await call(node, 'POST', '/api/node-state', flags);
  if (!res.ok) throw httpError(503, `${node} rejected node-state: ${res.error}`);
  return res.data;
}

async function resetFlags() {
  await Promise.all(NODES.map(async (node) => {
    await call(node, 'POST', '/api/node-state', { block_inbound: false, block_outbound: false });
  }));
}

function holdersOf(id) {
  const owner = cfg.ownerOf(id);
  return owner === 'hera' ? ['hera'] : ['hera', owner];
}

async function localRow(node, id) {
  if (node === cfg.nodeId) {
    try {
      const rows = await db.query('SELECT * FROM trips WHERE trip_id = ?', [id]);
      return rows[0]
        ? { ok: true, status: 200, data: { node, row: rows[0] } }
        : { ok: false, status: 404, error: `trip ${id} is not stored on ${node}` };
    } catch (err) {
      return { ok: false, status: 500, error: err.message };
    }
  }
  return call(node, 'GET', `/api/demo/local-row/${id}`);
}

function localView(res) {
  if (!res.ok) return { status: res.status, error: res.error };
  const row = res.data.row;
  return {
    status: res.status,
    value: row.total_amount === null || row.total_amount === undefined ? null : Number(row.total_amount),
    last_modified: row.last_modified === null || row.last_modified === undefined ? null : Number(row.last_modified),
    last_origin: row.last_origin ?? null,
    is_deleted: Number(row.is_deleted || 0),
  };
}

function readView(res) {
  if (!res.ok) return { status: res.status, error: res.error };
  const row = res.data.row;
  return {
    status: res.status,
    served_by: res.data.served_by || null,
    handled_by: res.data.handled_by || null,
    forwarded_from: res.data.forwarded_from || null,
    value: row ? Number(row.total_amount) : null,
    last_modified: row ? Number(row.last_modified) : null,
    last_origin: row ? row.last_origin ?? null : null,
    is_deleted: row ? Number(row.is_deleted) : 0,
  };
}

function readPath(id, isolation) {
  if (!isolation) return `/api/trips/${id}`;
  return `/api/trips/${id}?isolation=${encodeURIComponent(isolation)}`;
}

async function snapshot(id, isolation) {
  const out = {};
  await Promise.all(NODES.map(async (node) => {
    const [read, local] = await Promise.all([
      get(node, readPath(id, isolation)),
      localRow(node, id),
    ]);
    out[node] = { read: readView(read), local: localView(local) };
  }));
  return out;
}

function sameLocal(a, b) {
  if (!a || !b || a.status !== b.status) return false;
  if (a.status === 404) return true;
  if (a.status !== 200) return false;
  return Number(a.value) === Number(b.value)
    && Number(a.last_modified) === Number(b.last_modified)
    && String(a.last_origin ?? '') === String(b.last_origin ?? '')
    && Number(a.is_deleted) === Number(b.is_deleted);
}

async function waitConverged(id, timeoutMs = 15000, isolation) {
  const started = performance.now();
  const holders = holdersOf(id);
  let snap = null;

  while (performance.now() - started < timeoutMs) {
    snap = await snapshot(id, isolation);
    const locals = holders.map((node) => snap[node].local);
    const agree = locals.every((row) => sameLocal(row, locals[0]));
    if (agree && (locals[0].status === 200 || locals.every((row) => row.status === 404))) {
      return { ok: true, waited_ms: Math.round(performance.now() - started), snapshot: snap };
    }
    await sleep(150);
  }

  return { ok: false, waited_ms: Math.round(performance.now() - started), snapshot: snap };
}

// Reset the demo row to a known value and wait until every holder has it.
async function ensureBase(id, amount = BASE_AMOUNT) {
  const update = await call('hera', 'PUT', `/api/trips/${id}`, { total_amount: amount });

  if (!update.ok && update.status === 404) {
    const insert = await call('hera', 'POST', '/api/trips', {
      trip_id: id,
      vendor_name: 'Demo',
      tpep_pickup_datetime: '2025-01-01 00:00:00',
      tpep_dropoff_datetime: '2025-01-01 00:10:00',
      trip_distance: 1,
      total_amount: amount,
    });
    if (!insert.ok) throw httpError(502, `could not create demo row ${id}: ${insert.error}`);
  } else if (!update.ok) {
    throw httpError(502, `could not reset demo row ${id}: ${update.error}`);
  }

  const converged = await waitConverged(id, 10000);
  if (!converged.ok) {
    throw httpError(503, `demo row ${id} did not reach all holders before the scenario started`);
  }
  return converged.snapshot;
}

async function outboxFor(nodes, id, keys = null) {
  const wanted = keys ? new Set(keys.map((key) => `${key.node}:${Number(key.note_id)}`)) : null;
  const out = {};

  await Promise.all(nodes.map(async (node) => {
    const res = await get(node, '/api/outbox?status=ALL&limit=500');
    out[node] = !res.ok ? [] : res.data.rows
      .filter((row) => Number(row.trip_id) === Number(id))
      .filter((row) => !wanted || wanted.has(`${node}:${Number(row.note_id)}`))
      .map((row) => ({
        node,
        note_id: Number(row.note_id),
        origin_node: row.origin_node,
        operation: row.operation,
        target_node: row.target_node,
        status: row.status,
        attempts: Number(row.attempts),
        last_error: row.last_error,
        applied_at: row.applied_at,
      }));
  }));

  return out;
}

function winnerOf(a, b) {
  if (!a || a.last_modified === null || a.last_modified === undefined) return b;
  if (!b || b.last_modified === null || b.last_modified === undefined) return a;
  const ta = Number(a.last_modified);
  const tb = Number(b.last_modified);
  if (ta !== tb) return ta > tb ? a : b;
  return String(a.last_origin) > String(b.last_origin) ? a : b;
}

async function consistency(id, snap) {
  const holders = holdersOf(id);
  const locals = holders.map((node) => ({ node, ...snap[node].local }));
  const itemEqual = locals.every((row) => sameLocal(row, locals[0]));

  const verify = {};
  await Promise.all(NODES.map(async (node) => {
    const res = await get(node, '/api/verify');
    verify[node] = res.ok
      ? { rows: Number(res.data.rows), total_amount: Number(res.data.total_amount) }
      : { rows: null, total_amount: null, error: res.error };
  }));

  const { hera, artemis, athena } = verify;
  const haveAll = Boolean(hera && artemis && athena) && hera.rows !== null;
  const rowsOk = haveAll && hera.rows === artemis.rows + athena.rows;
  const totalOk = haveAll && Math.abs(hera.total_amount - (artemis.total_amount + athena.total_amount)) < 0.005;

  const checks = [
    {
      name: `holders agree on trip ${id}`,
      pass: itemEqual,
      detail: locals.map((row) => `${row.node}: ${row.status === 200
        ? (row.is_deleted ? 'deleted' : row.value)
        : `status ${row.status}`}`).join(', '),
    },
    {
      name: 'hera.rows == artemis.rows + athena.rows',
      pass: rowsOk,
      detail: haveAll ? `hera=${hera.rows} artemis=${artemis.rows} athena=${athena.rows}` : 'verify unavailable',
    },
    {
      name: 'hera.total_amount == artemis.total_amount + athena.total_amount',
      pass: totalOk,
      detail: haveAll ? `hera=${hera.total_amount} artemis=${artemis.total_amount} athena=${athena.total_amount}` : 'verify unavailable',
    },
  ];

  return {
    item_equal: itemEqual,
    holder_values: Object.fromEntries(locals.map((row) => [row.node, row.status === 200
      ? (row.is_deleted ? 'deleted' : row.value)
      : `status ${row.status}`])),
    fragment_invariant: rowsOk && totalOk,
    checks,
    verify,
    verdict: itemEqual && rowsOk && totalOk ? 'CONSISTENT' : 'INCONSISTENT',
  };
}

function gate() {
  let open;
  const wait = new Promise((resolve) => { open = resolve; });
  return { wait: () => wait, open: () => open() };
}

function makeClock() {
  const start = performance.now();
  return () => Math.round(performance.now() - start);
}

function readTx(tx, node, started, ended, res) {
  const view = readView(res);
  return {
    tx,
    node,
    op: 'read',
    started_ms: started,
    ended_ms: ended,
    status: view.status,
    served_by: view.served_by ?? null,
    handled_by: view.handled_by ?? null,
    forwarded_from: view.forwarded_from ?? null,
    value: view.value ?? null,
    last_modified: view.last_modified ?? null,
    last_origin: view.last_origin ?? null,
    is_deleted: view.is_deleted ?? null,
    error: view.error,
  };
}

function writeTx(tx, node, op, started, ended, res, before) {
  if (!res.ok) {
    return { tx, node, op, started_ms: started, ended_ms: ended, status: res.status, error: res.error };
  }
  const row = res.data.row || {};
  return {
    tx,
    node,
    op,
    started_ms: started,
    ended_ms: ended,
    status: res.status,
    before: before === undefined ? null : before,
    after: row.total_amount === null || row.total_amount === undefined ? null : Number(row.total_amount),
    last_modified: row.last_modified === null || row.last_modified === undefined ? null : Number(row.last_modified),
    last_origin: row.last_origin ?? null,
    is_deleted: row.is_deleted === null || row.is_deleted === undefined ? null : Number(row.is_deleted),
    note_id: res.data.note_id ?? null,
    target: res.data.target ?? null,
    handled_by: res.data.handled_by ?? null,
    forwarded_from: res.data.forwarded_from ?? null,
  };
}

function context() {
  return {
    cfg,
    db,
    NODES,
    BASE_AMOUNT,
    DEMO_MIN_ID,
    DEMO_MAX_ID,
    call,
    get,
    setFlag,
    resetFlags,
    holdersOf,
    localRow,
    localView,
    readView,
    readPath,
    snapshot,
    sameLocal,
    waitConverged,
    ensureBase,
    outboxFor,
    winnerOf,
    consistency,
    gate,
    sleep,
    readTx,
    writeTx,
  };
}

module.exports = { ...context(), context, makeClock, httpError };
