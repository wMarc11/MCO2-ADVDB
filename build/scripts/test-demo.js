// End-to-end check of the concurrency lab against three in-memory nodes.
// The lab uses the real HTTP API, outbox, worker and forwarding; only MySQL is
// replaced. Run it before deploying: npm run test:demo
const { spawn } = require('child_process');
const path = require('path');
const { validateResult } = require('../src/demo/contract');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(__dirname, 'memory-db-hook.js');
const TOKEN = 'test-token';
const BASE_PORT = Number(process.env.TEST_DEMO_PORT || 3400);
const NODES = ['hera', 'artemis', 'athena'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let URLS = {};

function check(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

async function call(node, method, endpoint, body) {
  const res = await fetch(`${URLS[node]}${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(40000),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch (_) {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed };
}

async function waitReady(url, child, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) {
      throw new Error(`node exited during startup (code ${child.exitCode})\n${child.output}`);
    }
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch (_) {
      // not listening yet
    }
    await sleep(150);
  }
  throw new Error(`node did not become ready: ${url}\n${child.output}`);
}

async function startCluster() {
  const handles = [];
  for (const node of NODES) {
    const port = new URL(URLS[node]).port;
    const child = spawn(
      process.execPath,
      ['--require', HOOK, path.join(ROOT, 'src', 'server.js')],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ID: node,
          PORT: port,
          URL_HERA: URLS.hera,
          URL_ARTEMIS: URLS.artemis,
          URL_ATHENA: URLS.athena,
          INTERNAL_TOKEN: TOKEN,
          WORKER_INTERVAL_MS: '500',
          REQUEST_TIMEOUT_MS: '1500',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    child.output = '';
    const capture = (chunk) => {
      child.output = (child.output + chunk.toString()).slice(-6000);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    handles.push({ node, child });
  }
  for (const { node, child } of handles) {
    await waitReady(URLS[node], child);
  }
  return handles;
}

async function stopCluster(handles) {
  for (const { child } of handles) {
    try { child.kill(); } catch (_) { /* already gone */ }
  }
  await sleep(300);
}

const RUNS = [
  { case: 1, variant: 'default', id: 9202 },
  { case: 2, variant: 'write-update', id: 9204 },
  { case: 2, variant: 'write-delete', id: 9204 },
  { case: 2, variant: 'reverse-update', id: 9204 },
  { case: 3, variant: 'update-update', id: 9206 },
  { case: 3, variant: 'update-delete', id: 9206 },
  { case: 3, variant: 'delete-delete', id: 9206 },
];

async function runOnce() {
  const results = [];
  for (const spec of RUNS) {
    const label = `case ${spec.case} ${spec.variant}`;
    try {
      const res = await call('hera', 'POST', '/api/demo/run', spec);
      check(res.status === 200, `${label} returned ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);

      const validated = validateResult(res.body);
      check(validated.ok, `${label} contract: ${validated.errors.join('; ')}`);
      check(res.body.case === spec.case, `${label} case echo`);
      check(res.body.item === spec.id, `${label} item echo`);

      const checks = res.body.consistency?.checks || [];
      const failed = checks.filter((item) => !item.pass);
      check(failed.length === 0, `${label} checks failed: ${failed.map((item) => `${item.name} (${item.detail})`).join('; ')}`);
      check(res.body.consistency.verdict === 'CONSISTENT', `${label} verdict ${res.body.consistency.verdict}`);

      if (spec.case === 3) {
        check(res.body.during_disagreed === true, `${label} should disagree before unblocking`);
        check(Boolean(res.body.expected_winner), `${label} expected winner missing`);

        // Lost-update prevention: both writers send the same expected version,
        // so one commits and the other must be rejected with 409.
        const statuses = res.body.transactions.map((tx) => tx.status).sort();
        check(
          statuses.filter((status) => status === 200).length === 1
            && statuses.filter((status) => status === 409).length === 1,
          `${label} should have one 200 and one 409 (got ${statuses.join(', ')})`
        );
        check(
          Array.isArray(res.body.occ?.accepted) && res.body.occ.accepted.length === 1,
          `${label} OCC accepted list missing`
        );
        check(
          Array.isArray(res.body.occ?.rejected) && res.body.occ.rejected.length === 1,
          `${label} OCC rejected list missing`
        );
      }
      if (spec.variant === 'update-update') {
        const final = res.body.snapshots.after.hera.local.value;
        check(Number(final) !== 110, `${label} must not compose deltas (got ${final})`);
      }

      results.push({ label, ok: true, verdict: res.body.consistency.verdict });
      console.log(`PASS  ${label}  (${res.body.duration_ms} ms)`);
    } catch (err) {
      results.push({ label, ok: false, error: err.message });
      console.log(`FAIL  ${label}\n      ${err.message}`);
    }
  }
  return results;
}

(async () => {
  const base = BASE_PORT;
  URLS = {
    hera: `http://127.0.0.1:${base}`,
    artemis: `http://127.0.0.1:${base + 1}`,
    athena: `http://127.0.0.1:${base + 2}`,
  };

  const handles = await startCluster();
  let passed = 0;
  let total = 0;
  try {
    const results = await runOnce();
    for (const result of results) {
      total++;
      if (result.ok) passed++;
    }
  } finally {
    await stopCluster(handles);
  }

  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
})();
