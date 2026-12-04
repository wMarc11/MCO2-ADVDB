/**
 * Step 4 experiment: four global failure/recovery cases, 3 runs each.
 *
 *   node tests/run-recovery.mjs
 */
import { NODES, req, csv, verifyAll, waitForConvergence, resetRow } from './lib.mjs';

const TRIP_A = 100;      // even ID -> fragment of shard-a
const TRIP_B = 401;      // odd ID  -> fragment of shard-b
const OUT = 'tests/results/recovery.csv';
const HEADER = [
  'case_id', 'description', 'run', 'failed_node', 'action', 'http_status',
  'consistent_during_failure', 'recovered', 'attempts_to_converge',
  'final_amount', 'duration_ms', 'result', 'remarks',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function record(row) { csv(OUT, HEADER, row); }

const fail = (node, scope) => req(NODES[node], '/api/admin/fail', {
  method: 'POST', body: { scope, enabled: true, note: 'test injection' },
});
const recover = (node) => req(NODES[node], '/api/admin/recover', { method: 'POST', body: {} });

async function amount(node, tripId) {
  const r = await req(NODES[node], `/api/trips/${tripId}`);
  return r.data && r.data.row ? Number(r.data.row.total_amount) : null;
}

async function run() {
  console.log('Recovery experiment ->', OUT);
  console.log('Nodes:', NODES);

  for (let runNo = 1; runNo <= 3; runNo += 1) {
    // Clean slate: clear all injected failures and reset both test rows.
    await Promise.all([recover('central'), recover('shard-a'), recover('shard-b')]);
    await resetRow(TRIP_A, 100);
    await resetRow(TRIP_B, 100);

    // ---------- Case 1: shard -> central replication fails ----------
    const t1 = Date.now();
    await fail('central', 'replication');
    const w1 = await req(NODES['shard-a'], `/api/trips/${TRIP_A}`, {
      method: 'PUT', body: { total_amount: 401 },
    });
    const during1 = await verifyAll(TRIP_A);
    record({
      case_id: 'R1', description: 'shard-a -> central write fails', run: runNo,
      failed_node: 'central', action: `PUT trip ${TRIP_A} at shard-a`, http_status: w1.status,
      consistent_during_failure: during1.consistent, recovered: 'pending', attempts_to_converge: 0,
      final_amount: await amount('shard-a', TRIP_A), duration_ms: Date.now() - t1,
      result: (w1.status === 202 && !during1.consistent) ? 'PASS' : 'FAIL',
      remarks: 'write queued in local outbox; user is not blocked',
    });

    // ---------- Case 2: central recovers and replays missed writes ----------
    const t2 = Date.now();
    await recover('central');
    const conv2 = await waitForConvergence(TRIP_A);
    record({
      case_id: 'R2', description: 'central recovers, missed write replayed', run: runNo,
      failed_node: 'central', action: 'POST /api/admin/recover on central', http_status: 200,
      consistent_during_failure: false, recovered: conv2.converged,
      attempts_to_converge: conv2.attempts,
      final_amount: await amount('central', TRIP_A), duration_ms: Date.now() - t2,
      result: conv2.converged && (await amount('central', TRIP_A)) === 401 ? 'PASS' : 'FAIL',
      remarks: 'shard-a flushOutbox retries idempotent op_id; central applies once',
    });

    // ---------- Case 3: central -> shard replication fails ----------
    const t3 = Date.now();
    await fail('shard-b', 'replication');
    const w3 = await req(NODES.central, `/api/trips/${TRIP_B}`, {
      method: 'PUT', body: { total_amount: 501 },
    });
    await sleep(300);
    const during3 = await verifyAll(TRIP_B);
    record({
      case_id: 'R3', description: 'central -> shard-b write fails', run: runNo,
      failed_node: 'shard-b', action: `PUT trip ${TRIP_B} at central`, http_status: w3.status,
      consistent_during_failure: during3.consistent, recovered: 'pending', attempts_to_converge: 0,
      final_amount: await amount('shard-b', TRIP_B), duration_ms: Date.now() - t3,
      result: (w3.status === 200 && !during3.consistent) ? 'PASS' : 'FAIL',
      remarks: 'global_log seq stays PENDING_TARGET; user commits centrally',
    });

    // ---------- Case 4: shard recovers and pulls missed writes ----------
    const t4 = Date.now();
    await recover('shard-b');
    const conv4 = await waitForConvergence(TRIP_B);
    record({
      case_id: 'R4', description: 'shard-b recovers, pulls missed write', run: runNo,
      failed_node: 'shard-b', action: 'POST /api/admin/recover on shard-b', http_status: 200,
      consistent_during_failure: false, recovered: conv4.converged,
      attempts_to_converge: conv4.attempts,
      final_amount: await amount('shard-b', TRIP_B), duration_ms: Date.now() - t4,
      result: conv4.converged && (await amount('shard-b', TRIP_B)) === 501 ? 'PASS' : 'FAIL',
      remarks: 'push replay + seq-based pull; applied_ops prevents duplicate application',
    });

    console.log(`  run ${runNo}: R1/R2/R3/R4 logged`);
  }
  console.log('Done. Open', OUT, 'for the full log.');
}

run().catch((e) => { console.error(e); process.exit(1); });
