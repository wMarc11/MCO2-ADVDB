// Smoke test for the 4 recovery lab scenarios against three in-memory nodes.
// Uses the real HTTP API, outbox, worker, and failure flags; only MySQL is replaced.
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(__dirname, 'memory-db-hook.js');
const TOKEN = 'test-token';
const BASE_PORT = Number(process.env.TEST_RECOVERY_PORT || 3500);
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
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch (_) { parsed = { raw: text }; }
  return { status: res.status, body: parsed };
}

async function waitReady(url, child, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`node exited during startup (code ${child.exitCode})\n${child.output}`);
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch (_) {}
    await sleep(150);
  }
  throw new Error(`node did not become ready: ${url}\n${child.output}`);
}

async function startCluster() {
  const handles = [];
  for (const node of NODES) {
    const port = new URL(URLS[node]).port;
    const child = spawn(process.execPath, ['--require', HOOK, path.join(ROOT, 'src', 'server.js')], {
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
    });
    child.output = '';
    const capture = (chunk) => { child.output = (child.output + chunk.toString()).slice(-6000); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    handles.push({ node, child });
  }
  for (const { node, child } of handles) await waitReady(URLS[node], child);
  return handles;
}

async function stopCluster(handles) {
  for (const { child } of handles) { try { child.kill(); } catch (_) {} }
  await sleep(300);
}

const RUNS = [
  { case: 1, variant: 'shard-to-central', id: 9210 },
  { case: 2, variant: 'central-recovery', id: 9212 },
  { case: 3, variant: 'central-to-shard', id: 9214 },
  { case: 4, variant: 'shard-recovery', id: 9216 },
];

async function runOnce() {
  const results = [];
  for (const spec of RUNS) {
    const label = `recovery case ${spec.case} ${spec.variant}`;
    try {
      const res = await call('hera', 'POST', '/api/recovery/run', spec);
      check(res.status === 200, `${label} returned ${res.status} ${JSON.stringify(res.body).slice(0, 400)}`);
      check(res.body.case === spec.case, `${label} case echo`);
      check(res.body.item === spec.id, `${label} item echo`);
      check(Array.isArray(res.body.transactions) && res.body.transactions.length > 0, `${label} missing transactions`);
      check(res.body.snapshots?.before && res.body.snapshots?.during && res.body.snapshots?.after, `${label} missing snapshots`);
      const checks = res.body.consistency?.checks || [];
      const failed = checks.filter((c) => !c.pass);
      check(failed.length === 0, `${label} checks failed: ${failed.map((c) => `${c.name} (${c.detail})`).join('; ')}`);
      check(res.body.consistency?.verdict === 'CONSISTENT', `${label} verdict ${res.body.consistency?.verdict}`);
      results.push({ label, ok: true });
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
    for (const r of results) { total++; if (r.ok) passed++; }
  } finally {
    await stopCluster(handles);
  }

  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
})();