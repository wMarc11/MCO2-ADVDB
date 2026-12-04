// HTTP surface for the concurrency lab. Scenario logic lives in ../demo/cases.js;
// this file owns routing, guards, timeouts, flag cleanup and contract checks.
const express = require('express');
const cfg = require('../config');
const helpers = require('../demo/helpers');
const contract = require('../demo/contract');
const db = require('../db');
const { wrap, httpError } = require('./controller_utils');

let cases = null;
try {
  cases = require('../demo/cases');
  const catalogCheck = contract.validateCatalog({ cases: cases.catalog });
  if (!catalogCheck.ok) throw new Error(catalogCheck.errors.join('; '));
} catch (err) {
  console.warn(`[${cfg.nodeId}] demo scenarios unavailable: ${err.message}`);
  cases = null;
}

const router = express.Router();
const RUN_TIMEOUT_MS = 30000;

function parseIsolation(value) {
  try {
    return db.isolationLevel(value);
  } catch (_) {
    throw httpError(400, `isolation must be one of: ${db.ISOLATION_LEVELS.join(', ')}`);
  }
}

let running = false;
let lastResult = null;
const history = [];

function catalogPayload() {
  if (!cases) {
    return { schema_version: contract.SCHEMA_VERSION, available: false, cases: [] };
  }
  return { schema_version: contract.SCHEMA_VERSION, available: true, cases: cases.catalog };
}

router.get('/cases', (_req, res) => res.json(catalogPayload()));
router.get('/last', (_req, res) => res.json({ result: lastResult }));
router.get('/history', (_req, res) => res.json({ runs: history.slice().reverse() }));

// Local row including tombstones. helpers.snapshot() uses this on remote nodes
// so the lab can show is_deleted=1 even though the public read hides it.
router.get('/local-row/:id', wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) throw httpError(400, 'trip_id must be an integer');
  const rows = await helpers.db.query('SELECT * FROM trips WHERE trip_id = ?', [id]);
  if (!rows.length) {
    return res.status(404).json({
      node: cfg.nodeId,
      error: `trip ${id} is not stored on ${cfg.nodeId}`,
    });
  }
  res.json({ node: cfg.nodeId, row: rows[0] });
}));

router.post('/run', wrap(async (req, res) => {
  if (running) throw httpError(409, 'a demo run is already in progress on this node');
  if (!cases) throw httpError(501, 'scenario module (src/demo/cases.js) is not installed on this node');

  const body = req.body || {};
  const caseNo = Number(body.case);
  if (![1, 2, 3].includes(caseNo)) throw httpError(400, 'case must be 1, 2, or 3');

  const entry = catalogPayload().cases.find((item) => item.case === caseNo);
  if (!entry) throw httpError(400, `case ${caseNo} is not in the catalog`);

  let variant = body.variant;
  if (!variant && entry.variants.length > 0) variant = entry.variants[0].id;
  variant = String(variant || '');
  if (!entry.variants.some((item) => item.id === variant)) {
    throw httpError(400, `variant must be one of: ${entry.variants.map((item) => item.id).join(', ')}`);
  }

  const isolation = parseIsolation(body.isolation);

  const rawId = body.id;
  let id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
    id = Number(entry.default_id);
  } else {
    id = Number(rawId);
  }
  if (!Number.isSafeInteger(id) || id < contract.MIN_TRIP_ID || id > contract.MAX_TRIP_ID) {
    throw httpError(400, `trip_id must be a positive 32-bit integer between ${contract.MIN_TRIP_ID} and ${contract.MAX_TRIP_ID}`);
  }

  running = true;
  let finalResult = null;

  try {
    const wallStart = Date.now();
    const ctx = helpers.context();
    ctx.caseNo = caseNo;
    ctx.variant = variant;
    ctx.id = id;
    ctx.isolation = isolation;
    ctx.node = cfg.nodeId;
    ctx.clock = helpers.makeClock();

    await helpers.resetFlags();

    // Stop the run if a node stops responding.
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(httpError(504, `case ${caseNo} exceeded ${RUN_TIMEOUT_MS} ms`)),
        RUN_TIMEOUT_MS
      );
      if (typeof timer.unref === 'function') timer.unref();
    });

    let result;
    try {
      result = await Promise.race([Promise.resolve().then(() => cases.run(ctx)), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    result.schema_version = contract.SCHEMA_VERSION;
    if (!result.run_id) result.run_id = `c${caseNo}-${Date.now()}`;
    result.case = caseNo;
    result.variant = variant;
    result.isolation = isolation;
    result.item = id;
    result.node = cfg.nodeId;
    if (!result.started_at) result.started_at = new Date(wallStart).toISOString();
    result.finished_at = new Date().toISOString();
    if (result.duration_ms === null || result.duration_ms === undefined) {
      result.duration_ms = Date.now() - wallStart;
    }

    const resultCheck = contract.validateResult(result);
    if (!resultCheck.ok) {
      throw httpError(500, `scenario result violates the demo contract: ${resultCheck.errors.join('; ')}`);
    }

    lastResult = result;
    let verdict;
    if (result.consistency) verdict = result.consistency.verdict;
    history.push({
      run_id: result.run_id,
      case: caseNo,
      variant,
      item: id,
      verdict,
      started_at: result.started_at,
    });
    if (history.length > 20) history.shift();

    finalResult = result;
  } finally {
    await helpers.resetFlags().catch(() => {});
    running = false;
  }

  // Respond only after the lab is unlocked and the flags are clean, so a client
  // can immediately start the next run without racing this one's cleanup.
  res.json(finalResult);
}));

module.exports = router;
