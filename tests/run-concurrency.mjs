/**
 * Step 3 experiment: concurrent read / read-write / write-write across nodes.
 * 3 cases x 4 isolation levels x 3 runs = 36 logged executions.
 *
 *   node tests/run-concurrency.mjs
 */
import { NODES, ISO_LEVELS, req, csv, verifyAll, waitForConvergence, resetRow, amountOf } from './lib.mjs';

const TRIP = 100;                       // even ID -> owned by shard-a, mirrored on central
const OUT = 'tests/results/concurrency.csv';
const HEADER = [
  'case_id', 'description', 'isolation', 'run', 'node_1', 'node_2',
  'http_1', 'http_2', 'observed_1', 'observed_2', 'duration_ms',
  'final_amount', 'consistent', 'expected', 'result', 'remarks',
];

function record(row) { csv(OUT, HEADER, row); }

async function scriptedRead(node, iso, delayMs, holdMs) {
  return req(node, '/api/test/txn', {
    method: 'POST',
    body: { trip_id: TRIP, op: 'read', isolation: iso, delayMs, holdMs },
  });
}

async function run() {
  console.log('Concurrency experiment ->', OUT);
  console.log('Nodes:', NODES);

  for (const iso of ISO_LEVELS) {
    for (let runNo = 1; runNo <= 3; runNo += 1) {
      // ---------- Case 1: concurrent reads of the same item ----------
      await resetRow(TRIP, 100);
      const t1 = Date.now();
      const [r1, r2] = await Promise.all([
        req(NODES['shard-a'], `/api/trips/${TRIP}?iso=${iso}`),
        req(NODES.central, `/api/trips/${TRIP}?iso=${iso}`),
      ]);
      const v1 = await waitForConvergence(TRIP, 5, 500);
      record({
        case_id: 'C1', description: 'two nodes read the same row', isolation: iso, run: runNo,
        node_1: 'shard-a', node_2: 'central', http_1: r1.status, http_2: r2.status,
        observed_1: amountOf(r1), observed_2: amountOf(r2), duration_ms: Date.now() - t1,
        final_amount: v1.verify.central && v1.verify.central.row ? v1.verify.central.row.total_amount : null,
        consistent: v1.converged, expected: 'both readers see 100.00',
        result: v1.converged && amountOf(r1) === 100 && amountOf(r2) === 100 ? 'PASS' : 'FAIL',
        remarks: 'read-only; no update anomaly expected at any isolation level',
      });

      // ---------- Case 2: writer + concurrent readers ----------
      await resetRow(TRIP, 100);
      const t2 = Date.now();
      const [readerA, writerB, readerC] = await Promise.all([
        scriptedRead(NODES['shard-a'], iso, 250, 100),
        req(NODES['shard-b'], `/api/trips/${TRIP}?iso=${iso}`, { method: 'PUT', body: { total_amount: 150 } }),
        scriptedRead(NODES.central, iso, 250, 100),
      ]);
      const v2 = await waitForConvergence(TRIP);
      const final2 = v2.verify.central && v2.verify.central.row ? Number(v2.verify.central.row.total_amount) : null;
      record({
        case_id: 'C2', description: 'one writer, two concurrent readers', isolation: iso, run: runNo,
        node_1: `shard-a(${readerA.data && readerA.data.before}->${readerA.data && readerA.data.after})`,
        node_2: `central(${readerC.data && readerC.data.before}->${readerC.data && readerC.data.after})`,
        http_1: readerA.status, http_2: writerB.status,
        observed_1: final2, observed_2: writerB.status === 200 ? 150 : 'queued', duration_ms: Date.now() - t2,
        final_amount: final2, consistent: v2.converged,
        expected: 'final = 150.00 on all nodes; readers see a committed value',
        result: v2.converged && final2 === 150 ? 'PASS' : 'FAIL',
        remarks: `writer_http=${writerB.status}; reader values logged in node columns`,
      });

      // ---------- Case 3: two concurrent writers to the same row ----------
      await resetRow(TRIP, 100);
      const t3 = Date.now();
      const [w1, w2] = await Promise.all([
        req(NODES['shard-a'], `/api/trips/${TRIP}?iso=${iso}`, { method: 'PUT', body: { total_amount: 200 } }),
        req(NODES['shard-b'], `/api/trips/${TRIP}?iso=${iso}`, { method: 'PUT', body: { total_amount: 300 } }),
      ]);
      const v3 = await waitForConvergence(TRIP);
      const final3 = v3.verify.central && v3.verify.central.row ? Number(v3.verify.central.row.total_amount) : null;
      record({
        case_id: 'C3', description: 'two nodes write the same row', isolation: iso, run: runNo,
        node_1: 'shard-a(amount=200)', node_2: 'shard-b(amount=300)',
        http_1: w1.status, http_2: w2.status,
        observed_1: w1.status, observed_2: w2.status, duration_ms: Date.now() - t3,
        final_amount: final3, consistent: v3.converged,
        expected: 'final is one of {200.00, 300.00} and identical on all nodes',
        result: v3.converged && [200, 300].includes(final3) ? 'PASS' : 'FAIL',
        remarks: 'coordinator lease + row FOR UPDATE serialise conflicting writes',
      });

      console.log(`  ${iso} run ${runNo}: C1/C2/C3 logged`);
    }
  }
  console.log('Done. Open', OUT, 'for the full log.');
}

run().catch((e) => { console.error(e); process.exit(1); });
