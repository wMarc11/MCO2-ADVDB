// Read-only smoke test for one deployed node.
//
// Usage:
//   node scripts/smoke-api.js http://127.0.0.1:10064
//   node scripts/smoke-api.js http://10.20.200.64:10064 http://10.20.200.65:10064
//
// It checks the web UI's API surface, reports, cluster view, and concurrency-lab
// catalog. It does not run a lab scenario, so it never writes demo rows.
const BASES = process.argv.slice(2).filter((arg) => /^https?:\/\//i.test(arg));

if (!BASES.length) {
  console.error('usage: node scripts/smoke-api.js <base-url> [base-url ...]');
  process.exit(2);
}

const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 10000);
const REPORT_IDS = [
  'vendor-summary',
  'daily-activity',
  'distance-bands',
  'deleted-records',
  'consistency-audit',
];

function urlFor(base, path) {
  return new URL(path.replace(/^\//, ''), base.endsWith('/') ? base : `${base}/`).toString();
}

async function request(base, path) {
  const res = await fetch(urlFor(base, path), { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = null;
  }
  return { status: res.status, ok: res.ok, text, data, contentType: res.headers.get('content-type') || '' };
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function test(base, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}  ${Date.now() - started} ms`);
    return true;
  } catch (err) {
    console.log(`FAIL  ${name}\n      ${err.message}`);
    return false;
  }
}

async function smoke(base) {
  console.log(`\nSmoke testing ${base}`);
  let passed = 0;
  let total = 0;

  const run = async (name, fn) => {
    total += 1;
    if (await test(base, name, fn)) passed += 1;
  };

  await run('/api/health', async () => {
    const res = await request(base, '/api/health');
    check(res.ok && res.data?.ok === true, `HTTP ${res.status}`);
    check(['hera', 'artemis', 'athena'].includes(res.data.node), `unexpected node ${res.data.node}`);
    return `${res.data.node} / ${res.data.role}`;
  });

  await run('GET /api/trips (cluster-wide listing)', async () => {
    const res = await request(base, '/api/trips?limit=3');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    check(Array.isArray(res.data.rows), 'rows must be an array');
    check(Number.isInteger(Number(res.data.total)), 'total must be an integer');
    check(res.data.rows.length <= 3, 'limit was not respected');
    return `total=${res.data.total}, served_by=${res.data.served_by}`;
  });

  await run('GET /api/local/stats', async () => {
    const res = await request(base, '/api/local/stats');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    for (const key of ['live_rows', 'deleted_rows', 'live_even', 'live_odd', 'live_total']) {
      check(Number.isFinite(Number(res.data.stats?.[key])), `missing stats.${key}`);
    }
    return `live=${res.data.stats.live_rows}, deleted=${res.data.stats.deleted_rows}`;
  });

  await run('GET /api/verify', async () => {
    const res = await request(base, '/api/verify');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    check(Number.isFinite(Number(res.data.rows)), 'rows must be numeric');
    return `rows=${res.data.rows}, total=${res.data.total_amount}`;
  });

  await run('GET /api/reports', async () => {
    const res = await request(base, '/api/reports');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    const ids = (res.data.reports || []).map((report) => report.id);
    for (const id of REPORT_IDS) check(ids.includes(id), `missing report ${id}`);
    return `${ids.length} reports`;
  });

  for (const id of REPORT_IDS) {
    await run(`GET /api/reports/${id}`, async () => {
      const res = await request(base, `/api/reports/${id}`);
      check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
      check(Array.isArray(res.data.columns) && res.data.columns.length > 0, 'columns missing');
      check(Array.isArray(res.data.rows), 'rows missing');
      return `${res.data.row_count} rows, served_by=${res.data.served_by}`;
    });
  }

  await run('GET /api/cluster/summary', async () => {
    const res = await request(base, '/api/cluster/summary');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    const unreachable = Object.entries(res.data.nodes || {})
      .filter(([, stats]) => !stats.reached)
      .map(([node]) => node);
    check(unreachable.length === 0, `unreachable: ${unreachable.join(', ')}`);
    check(res.data.verdict === 'CONSISTENT', `verdict is ${res.data.verdict}`);
    return `verdict=${res.data.verdict}`;
  });

  await run('GET /api/cluster/flags', async () => {
    const res = await request(base, '/api/cluster/flags');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    const unreachable = Object.entries(res.data.nodes || {})
      .filter(([, entry]) => !entry.reached)
      .map(([node]) => node);
    check(unreachable.length === 0, `unreachable: ${unreachable.join(', ')}`);
    return 'all three nodes reached';
  });

  await run('GET /api/cluster/outbox', async () => {
    const res = await request(base, '/api/cluster/outbox?status=PENDING&limit=5');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    check(Number.isFinite(Number(res.data.pending_total)), 'pending_total missing');
    return `pending=${res.data.pending_total} (warn only if > 0)`;
  });

  await run('GET /api/demo/cases', async () => {
    const res = await request(base, '/api/demo/cases');
    check(res.ok, `HTTP ${res.status}: ${res.data?.error || res.text.slice(0, 120)}`);
    check(res.data.available === true, 'scenario module is not installed');
    const cases = (res.data.cases || []).map((entry) => entry.case).sort();
    check(JSON.stringify(cases) === JSON.stringify([1, 2, 3]), `cases are ${cases.join(', ')}`);
    return `${res.data.cases.length} cases`;
  });

  console.log(`\n${passed}/${total} checks passed on ${base}`);
  return passed === total;
}

(async () => {
  const results = [];
  for (const base of BASES) results.push(await smoke(base));
  process.exit(results.every(Boolean) ? 0 : 1);
})();
