// HTTP surface for the recovery lab. Scenario logic lives in ../demo/recovery_cases.js.
const express = require('express');
const { performance } = require('perf_hooks');
const cfg = require('../config');
const helpers = require('../demo/helpers');
const contract = require('../demo/contract');
const { wrap, httpError } = require('./controller_utils');

let cases = null;
try {
  cases = require('../demo/recovery_cases');
  if (!Array.isArray(cases.catalog) || !cases.catalog.length) throw new Error('recovery catalog missing');
} catch (err) {
  console.warn(`[${cfg.nodeId}] recovery scenarios unavailable: ${err.message}`);
  cases = null;
}

const router = express.Router();
const RUN_TIMEOUT_MS = 45000;

let running = false;
let lastResult = null;
const history = [];

function catalogPayload() {
  if (!cases) {
    return { schema_version: contract.SCHEMA_VERSION, available: false, cases: [] };
  }
  return { schema_version: contract.SCHEMA_VERSION, available: true, cases: cases.catalog };
}

function validateRecoveryResult(result) {
  const errors = [];
  if (!result || typeof result !== 'object') {
    return { ok: false, errors: ['result must be an object'] };
  }
  if (![1, 2, 3, 4].includes(result.case)) errors.push('case must be 1, 2, 3, or 4');
  if (typeof result.run_id !== 'string' || !result.run_id) errors.push('run_id must be a non-empty string');
  if (!Array.isArray(result.transactions) || !result.transactions.length) {
    errors.push('transactions must be a non-empty array');
  }
  if (!result.snapshots || !result.snapshots.before || !result.snapshots.after) {
    errors.push('snapshots.before/after required');
  }
  if (!result.consistency || !Array.isArray(result.consistency.checks)) {
    errors.push('consistency.checks required');
  }
  let verdict;
  if (result.consistency) verdict = result.consistency.verdict;
  if (!['CONSISTENT', 'INCONSISTENT', 'UNKNOWN'].includes(verdict)) errors.push('invalid verdict');
  return { ok: errors.length === 0, errors };
}

router.get('/cases', (_req, res) => res.json(catalogPayload()));
router.get('/last', (_req, res) => res.json({ result: lastResult }));
router.get('/history', (_req, res) => res.json({ runs: history.slice().reverse() }));

router.post('/run', wrap(async (req, res) => {
  if (running) throw httpError(409, 'a recovery run is already in progress on this node');
  if (!cases) throw httpError(501, 'recovery scenarios are not installed on this node');

  const body = req.body || {};
  const caseNo = Number(body.case);
  if (![1, 2, 3, 4].includes(caseNo)) throw httpError(400, 'case must be 1, 2, 3, or 4');

  const entry = catalogPayload().cases.find((item) => item.case === caseNo);
  if (!entry) throw httpError(400, `case ${caseNo} is not in the catalog`);

  let variant = body.variant;
  if (!variant && entry.variants.length > 0) variant = entry.variants[0].id;
  variant = String(variant || '');
  if (!entry.variants.some((item) => item.id === variant)) {
    throw httpError(400, `variant must be one of: ${entry.variants.map((item) => item.id).join(', ')}`);
  }

  const rawId = body.id;
  let id;
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
    id = Number(entry.default_id);
  } else {
    id = Number(rawId);
  }
  if (!Number.isInteger(id) || id < contract.DEMO_MIN_ID || id > contract.DEMO_MAX_ID) {
    throw httpError(400, `trip_id must be an integer between ${contract.DEMO_MIN_ID} and ${contract.DEMO_MAX_ID}`);
  }

  running = true;
  let finalResult = null;

  try {
    const wallStart = Date.now();
    const ctx = helpers.context();
    ctx.caseNo = caseNo;
    ctx.variant = variant;
    ctx.id = id;
    ctx.node = cfg.nodeId;
    ctx.clock = helpers.makeClock();

    await helpers.resetFlags();

    // Stop the run if a node stops responding.
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(httpError(504, `recovery case ${caseNo} exceeded ${RUN_TIMEOUT_MS} ms`)),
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
    if (!result.run_id) result.run_id = `r${caseNo}-${Date.now()}`;
    result.case = caseNo;
    result.variant = variant;
    result.item = id;
    result.node = cfg.nodeId;
    if (!result.started_at) result.started_at = new Date(wallStart).toISOString();
    result.finished_at = new Date().toISOString();
    if (result.duration_ms === null || result.duration_ms === undefined) {
      result.duration_ms = Date.now() - wallStart;
    }

    const check = validateRecoveryResult(result);
    if (!check.ok) throw httpError(500, `recovery result invalid: ${check.errors.join('; ')}`);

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

  res.json(finalResult);
}));

module.exports = router;
