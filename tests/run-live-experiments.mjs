/**
 * Runs the required experiment matrix against the deployed app:
 *
 *   concurrency: 3 cases x 4 isolation levels x 3 runs = 36
 *   recovery:    4 cases x 3 runs                      = 12
 *
 * Outputs:
 *   tests/results/concurrency.csv
 *   tests/results/recovery.csv
 *   tests/results/concurrency-details.json
 *   tests/results/recovery-details.json
 *   tests/results/summary.json
 *
 * Usage:
 *   node tests/run-live-experiments.mjs
 *   node tests/run-live-experiments.mjs http://103.231.240.136:10064
 *   node tests/run-live-experiments.mjs --only=concurrency
 *   node tests/run-live-experiments.mjs --only=recovery
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.join(HERE, 'results');

const args = process.argv.slice(2);
const onlyArg = args.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice(7) : 'all';
const BASE = (args.find((a) => a.startsWith('http')) || 'http://103.231.240.136:10064').replace(/\/+$/, '');

const ISOLATIONS = [
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
];
const RUNS = 3;
const CONCURRENCY_CASES = [1, 2, 3];
const RECOVERY_CASES = [1, 2, 3, 4];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(method, endpoint, body, timeoutMs = 60000) {
  const res = await fetch(`${BASE}${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(header, rows) {
  return [header.join(','), ...rows.map((row) => header.map((key) => csvCell(row[key])).join(','))].join('\n') + '\n';
}

function checkStats(result) {
  const checks = result?.consistency?.checks || [];
  const passed = checks.filter((item) => item.pass).length;
  return { passed, total: checks.length, failed: checks.filter((item) => !item.pass) };
}

function localValue(snapshot, node) {
  const local = snapshot?.[node]?.local;
  if (!local) return 'missing';
  if (local.status !== 200) return `status ${local.status}`;
  return Number(local.is_deleted) === 1 ? 'deleted' : String(local.value);
}

function transactionSummary(result) {
  return (result?.transactions || [])
    .map((tx) => `${tx.tx}@${tx.node}:${tx.op}:${tx.status}${tx.value !== undefined && tx.value !== null ? `=${tx.value}` : ''}`)
    .join(' | ');
}

function statusSummary(result) {
  return (result?.transactions || [])
    .map((tx) => `${tx.tx}@${tx.node}=${tx.status}`)
    .join(' | ');
}

async function catalog() {
  const { status, data } = await request('GET', '/api/demo/cases');
  if (status !== 200) throw new Error(`/api/demo/cases failed: ${status}`);
  return data.cases;
}

async function runConcurrency() {
  const cases = await catalog();
  const header = [
    'case_id', 'case_title', 'variant', 'isolation', 'run', 'item',
    'nodes', 'http_statuses', 'observed_values', 'final_value',
    'final_last_modified', 'convergence_ms', 'verdict', 'pass',
    'checks_passed', 'checks_total', 'run_id', 'started_at', 'duration_ms', 'remarks',
  ];
  const rows = [];
  const details = [];

  for (const caseNo of CONCURRENCY_CASES) {
    const entry = cases.find((item) => item.case === caseNo);
    if (!entry) throw new Error(`case ${caseNo} missing from catalog`);
    const variant = entry.variants[0].id;
    const id = entry.default_id;

    for (const isolation of ISOLATIONS) {
      for (let runNo = 1; runNo <= RUNS; runNo += 1) {
        const label = `C${caseNo} ${isolation} run ${runNo}`;
        process.stdout.write(`${label} ... `);
        const started = Date.now();

        const res = await request('POST', '/api/demo/run', {
          case: caseNo,
          variant,
          id,
          isolation,
        }, 60000);

        const result = res.data;
        const stats = checkStats(result);
        const verdict = result?.consistency?.verdict || 'UNKNOWN';
        const pass = res.status === 200 && verdict === 'CONSISTENT' && stats.total > 0 && stats.failed.length === 0;
        const after = result?.snapshots?.after || {};
        const finalValue = localValue(after, 'hera');
        const finalLastModified = after?.hera?.local?.last_modified ?? null;
        const duration = Date.now() - started;

        rows.push({
          case_id: `C${caseNo}`,
          case_title: entry.title,
          variant,
          isolation,
          run: runNo,
          item: id,
          nodes: 'hera,artemis,athena',
          http_statuses: statusSummary(result),
          observed_values: `before=${localValue(result?.snapshots?.before, 'hera')}; during=${localValue(result?.snapshots?.during, 'hera')}; after=${finalValue}`,
          final_value: finalValue,
          final_last_modified: finalLastModified,
          convergence_ms: result?.convergence_ms ?? '',
          verdict,
          pass: pass ? 'PASS' : 'FAIL',
          checks_passed: stats.passed,
          checks_total: stats.total,
          run_id: result?.run_id || '',
          started_at: result?.started_at || new Date(started).toISOString(),
          duration_ms: duration,
          remarks: res.status === 200
            ? stats.failed.map((item) => `${item.name}: ${item.detail}`).join('; ')
            : `HTTP ${res.status}: ${result?.error || ''}`,
        });

        details.push({ label, http_status: res.status, result });
        console.log(`${pass ? 'PASS' : 'FAIL'} (${duration} ms, ${verdict})`);
        await sleep(250);
      }
    }
  }

  await writeFile(path.join(RESULTS, 'concurrency.csv'), csv(header, rows));
  await writeFile(path.join(RESULTS, 'concurrency-details.json'), JSON.stringify(details, null, 2));
  return rows;
}

function recoveryFailureTarget(result) {
  const text = `${result?.title || ''} ${(result?.notes || []).join(' ')}`.toLowerCase();
  if (text.includes('shard write, replication to central')) return 'hera (central inbound)';
  if (text.includes('central recovers')) return 'hera (central inbound)';
  if (text.includes('central write')) return 'owner shard (inbound)';
  if (text.includes('recovers and applies missed writes')) return 'owner shard (inbound)';
  return '';
}

async function runRecovery() {
  const { status, data } = await request('GET', '/api/recovery/cases');
  if (status !== 200) throw new Error(`/api/recovery/cases failed: ${status}`);
  const cases = data.cases;

  const header = [
    'case_id', 'case_title', 'variant', 'run', 'item', 'failed_or_recovering_node',
    'http_status', 'consistent_during_failure', 'recovered', 'outbox_evidence',
    'convergence_ms', 'final_value', 'verdict', 'pass', 'checks_passed',
    'checks_total', 'run_id', 'started_at', 'duration_ms', 'remarks',
  ];
  const rows = [];
  const details = [];

  for (const caseNo of RECOVERY_CASES) {
    const entry = cases.find((item) => item.case === caseNo);
    if (!entry) throw new Error(`recovery case ${caseNo} missing from catalog`);
    const variant = entry.variants[0].id;
    const id = entry.default_id;

    for (let runNo = 1; runNo <= RUNS; runNo += 1) {
      const label = `R${caseNo} run ${runNo}`;
      process.stdout.write(`${label} ... `);
      const started = Date.now();

      const res = await request('POST', '/api/recovery/run', {
        case: caseNo,
        variant,
        id,
      }, 90000);

      const result = res.data;
      const stats = checkStats(result);
      const verdict = result?.consistency?.verdict || 'UNKNOWN';
      const pass = res.status === 200 && verdict === 'CONSISTENT' && stats.total > 0 && stats.failed.length === 0;
      const after = result?.snapshots?.after || {};
      const during = result?.snapshots?.during || {};
      const notes = result?.replication || {};
      const noteCount = Object.values(notes).flat().length;
      const pendingCount = Object.values(notes)
        .flat()
        .filter((note) => note.status !== 'APPLIED' || Number(note.attempts) > 0).length;
      const duringValues = ['hera', 'artemis', 'athena']
        .map((node) => `${node}=${localValue(during, node)}`)
        .join(', ');

      rows.push({
        case_id: `R${caseNo}`,
        case_title: entry.title,
        variant,
        run: runNo,
        item: id,
        failed_or_recovering_node: recoveryFailureTarget(result),
        http_status: (result?.transactions || []).map((tx) => tx.status).join('/'),
        consistent_during_failure: result?.consistency?.verdict === 'CONSISTENT' ? 'unknown/after-only' : 'no',
        recovered: result?.convergence_ms !== undefined && verdict === 'CONSISTENT' ? 'yes' : 'no',
        outbox_evidence: `${noteCount} note(s), ${pendingCount} pending/attempted`,
        convergence_ms: result?.convergence_ms ?? '',
        final_value: localValue(after, 'hera'),
        verdict,
        pass: pass ? 'PASS' : 'FAIL',
        checks_passed: stats.passed,
        checks_total: stats.total,
        run_id: result?.run_id || '',
        started_at: result?.started_at || new Date(started).toISOString(),
        duration_ms: Date.now() - started,
        remarks: res.status === 200
          ? [duringValues, ...stats.failed.map((item) => `${item.name}: ${item.detail}`)].join('; ')
          : `HTTP ${res.status}: ${result?.error || ''}`,
      });

      details.push({ label, http_status: res.status, result });
      console.log(`${pass ? 'PASS' : 'FAIL'} (${Date.now() - started} ms, ${verdict})`);
      await sleep(500);
    }
  }

  await writeFile(path.join(RESULTS, 'recovery.csv'), csv(header, rows));
  await writeFile(path.join(RESULTS, 'recovery-details.json'), JSON.stringify(details, null, 2));
  return rows;
}

async function verifyCluster() {
  const out = {};
  for (const [name, url] of Object.entries({
    hera: BASE,
    artemis: 'http://103.231.240.136:10065',
    athena: 'http://103.231.240.136:10066',
  })) {
    const res = await fetch(`${url}/api/verify`, { signal: AbortSignal.timeout(15000) });
    out[name] = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  }
  return out;
}

async function main() {
  await mkdir(RESULTS, { recursive: true });
  console.log(`Base node: ${BASE}`);
  console.log(`Only: ${only}`);

  const health = await request('GET', '/api/health');
  if (health.status !== 200) throw new Error(`base node is not healthy: ${health.status}`);
  console.log('Health:', health.data);

  const beforeVerify = await verifyCluster();
  console.log('Verify before:', beforeVerify);

  const startedAt = new Date().toISOString();
  const concurrencyRows = only === 'recovery' ? [] : await runConcurrency();
  const recoveryRows = only === 'concurrency' ? [] : await runRecovery();
  const afterVerify = await verifyCluster();

  const summarize = (rows) => ({
    total: rows.length,
    pass: rows.filter((row) => row.pass === 'PASS').length,
    fail: rows.filter((row) => row.pass === 'FAIL').length,
    by_case: Object.fromEntries([...new Set(rows.map((row) => row.case_id))].map((caseId) => {
      const subset = rows.filter((row) => row.case_id === caseId);
      return [caseId, {
        total: subset.length,
        pass: subset.filter((row) => row.pass === 'PASS').length,
        fail: subset.filter((row) => row.pass === 'FAIL').length,
      }];
    })),
  });

  const summary = {
    base: BASE,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    concurrency: summarize(concurrencyRows),
    recovery: summarize(recoveryRows),
    verify_before: beforeVerify,
    verify_after: afterVerify,
  };

  await writeFile(path.join(RESULTS, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('\nSummary:', JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
