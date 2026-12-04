// Recovery scenarios for the 4 global failure/recovery cases required by MCO2.
// Uses the same snapshot/outbox/flag helpers as the concurrency lab.
const { SCHEMA_VERSION } = require('./contract');

const catalog = [
  {
    case: 1,
    title: 'Shard → Central replication fails',
    description: 'A write on Node 2/3 succeeds locally, but replication to the central node fails on write.',
    default_id: 9210,
    variants: [{ id: 'shard-to-central', label: 'Run Case 1' }],
  },
  {
    case: 2,
    title: 'Central recovers missed writes',
    description: 'Central comes back online and receives write transactions it missed while unavailable.',
    default_id: 9212,
    variants: [{ id: 'central-recovery', label: 'Run Case 2' }],
  },
  {
    case: 3,
    title: 'Central → Shard replication fails',
    description: 'A write on the central node succeeds locally, but replication to Node 2/3 fails on write.',
    default_id: 9214,
    variants: [{ id: 'central-to-shard', label: 'Run Case 3' }],
  },
  {
    case: 4,
    title: 'Shard recovers missed writes',
    description: 'Node 2/3 comes back online and receives write transactions it missed while unavailable.',
    default_id: 9216,
    variants: [{ id: 'shard-recovery', label: 'Run Case 4' }],
  },
];

function check(name, pass, detail) {
  return { name, pass: Boolean(pass), detail: String(detail ?? '') };
}

function addChecks(consistency, extra) {
  consistency.checks.push(...extra);
  if (extra.some((item) => !item.pass)) consistency.verdict = 'INCONSISTENT';
  return consistency;
}

function val(local) {
  if (!local || local.status !== 200) return `status ${local?.status ?? 'missing'}`;
  return Number(local.is_deleted) === 1 ? 'deleted' : Number(local.value);
}

async function flushAll(ctx) {
  await Promise.all(ctx.NODES.map((node) => ctx.call(node, 'POST', '/api/replication/flush')));
}

async function waitPendingDrain(ctx, node, id, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await ctx.get(node, '/api/outbox?status=PENDING&limit=200');
    if (res.ok) {
      const pending = (res.data.rows || []).filter((r) => Number(r.trip_id) === Number(id));
      if (pending.length === 0) return { ok: true, waited_ms: Date.now() - start };
    }
    await ctx.sleep(250);
  }
  return { ok: false, waited_ms: Date.now() - start };
}

// Case 1: write on a shard, replication to central fails (central inbound blocked).
async function case1(ctx) {
  const id = ctx.id;
  const owner = ctx.cfg.ownerOf(id); // artemis for even, athena for odd
  const writer = owner;
  const amount = 111.11;
  const before = await ctx.ensureBase(id, ctx.BASE_AMOUNT);
  const clock = ctx.clock;
  const transactions = [];

  await ctx.setFlag('hera', { block_inbound: true });

  const t0 = clock();
  const writeRes = await ctx.call(writer, 'PUT', `/api/trips/${id}`, { total_amount: amount });
  transactions.push(ctx.writeTx('W1', writer, 'update', t0, clock(), writeRes, ctx.BASE_AMOUNT));

  // Give worker a chance to attempt delivery and record failure.
  await ctx.sleep(3500);
  await ctx.call(writer, 'POST', '/api/replication/flush');

  const during = await ctx.snapshot(id);
  const outbox = await ctx.outboxFor([writer], id);

  // Recover so the system is left clean and to show convergence evidence.
  await ctx.setFlag('hera', { block_inbound: false });
  await flushAll(ctx);
  const converged = await ctx.waitConverged(id, 15000);
  const after = converged.snapshot || await ctx.snapshot(id);
  const consistency = await ctx.consistency(id, after);

  const pendingOrFailed = (outbox[writer] || []).some((n) =>
    n.target_node === 'hera' && (n.status === 'PENDING' || Number(n.attempts) > 0)
  );
  const heraDuring = during.hera?.local;
  const writerDuring = during[writer]?.local;

  addChecks(consistency, [
    check('write on shard was accepted', writeRes.ok, `${writer} status=${writeRes.status}`),
    check('shard had new value during failure', Number(writerDuring?.value) === amount, `${writer} during=${val(writerDuring)}`),
    check('central missed the write during failure', Number(heraDuring?.value) !== amount, `hera during=${val(heraDuring)}`),
    check('outbox shows pending/attempted delivery to central', pendingOrFailed,
      JSON.stringify((outbox[writer] || []).map((n) => ({ to: n.target_node, status: n.status, attempts: n.attempts, err: n.last_error })))),
    check('central caught up after recovery', converged.ok && Number(after.hera?.local?.value) === amount,
      `hera after=${val(after.hera?.local)}, converged=${converged.ok}`),
  ]);

  return {
    title: 'Case 1: Shard write, replication to central fails',
    transactions,
    snapshots: { before, during, after },
    replication: outbox,
    consistency,
    convergence_ms: converged.waited_ms,
    notes: [
      `hera.block_inbound=true simulated central write failure for incoming replication.`,
      `Write was issued to ${writer} (owner of ${id}); local commit succeeded so the user got a success response.`,
      pendingOrFailed
        ? 'Outbox note to hera remained pending/failed while central was unavailable.'
        : 'Outbox did not record a pending/failed note; check worker timing.',
      converged.ok ? `After unblocking, hera converged in ${converged.waited_ms} ms.` : 'Central did not converge within 15s.',
    ],
  };
}

// Case 2: central recovers missed writes. Inject failure, perform writes, recover.
async function case2(ctx) {
  const id = ctx.id;
  const owner = ctx.cfg.ownerOf(id);
  const writer = owner;
  const amounts = [122.22, 133.33];
  const before = await ctx.ensureBase(id, ctx.BASE_AMOUNT);
  const clock = ctx.clock;
  const transactions = [];

  await ctx.setFlag('hera', { block_inbound: true });

  for (let i = 0; i < amounts.length; i++) {
    const t0 = clock();
    const res = await ctx.call(writer, 'PUT', `/api/trips/${id}`, { total_amount: amounts[i] });
    transactions.push(ctx.writeTx(`W${i + 1}`, writer, 'update', t0, clock(), res, i === 0 ? ctx.BASE_AMOUNT : amounts[i - 1]));
    await ctx.sleep(200);
  }

  await ctx.sleep(2000);
  await ctx.call(writer, 'POST', '/api/replication/flush');
  const during = await ctx.snapshot(id);
  const outboxDuring = await ctx.outboxFor([writer], id);

  // Recovery: central comes back online.
  await ctx.setFlag('hera', { block_inbound: false });
  await flushAll(ctx);
  const converged = await ctx.waitConverged(id, 15000);
  const after = converged.snapshot || await ctx.snapshot(id);
  const consistency = await ctx.consistency(id, after);

  const lastAmount = amounts[amounts.length - 1];
  const heraMissed = Number(during.hera?.local?.value) !== lastAmount;
  const pendingDuring = (outboxDuring[writer] || []).some((n) => n.target_node === 'hera' && n.status !== 'APPLIED');

  addChecks(consistency, [
    check('both shard writes were accepted', transactions.every((t) => t.status === 200),
      transactions.map((t) => `${t.tx}:${t.status}`).join(', ')),
    check('central missed latest write while unavailable', heraMissed, `hera during=${val(during.hera?.local)}, expected=${lastAmount}`),
    check('outbox had undelivered notes to central during failure', pendingDuring,
      (outboxDuring[writer] || []).map((n) => `${n.note_id}:${n.status}`).join(', ')),
    check('central recovered and applied missed writes', converged.ok && Number(after.hera?.local?.value) === lastAmount,
      `hera after=${val(after.hera?.local)}`),
  ]);

  return {
    title: 'Case 2: Central recovers and applies missed writes',
    transactions,
    snapshots: { before, during, after },
    replication: outboxDuring,
    consistency,
    convergence_ms: converged.waited_ms,
    notes: [
      'Central was unavailable (block_inbound) while two shard writes were committed.',
      `Central missed the latest value (${lastAmount}) during failure; outbox retained pending notes.`,
      converged.ok ? `Central caught up after recovery in ${converged.waited_ms} ms.` : 'Central did not converge within 15s.',
    ],
  };
}

// Case 3: write on central, replication to a shard fails (shard inbound blocked).
async function case3(ctx) {
  const id = ctx.id;
  const owner = ctx.cfg.ownerOf(id); // target shard
  const targetShard = owner;
  const amount = 144.44;
  const before = await ctx.ensureBase(id, ctx.BASE_AMOUNT);
  const clock = ctx.clock;
  const transactions = [];

  await ctx.setFlag(targetShard, { block_inbound: true });

  const t0 = clock();
  const writeRes = await ctx.call('hera', 'PUT', `/api/trips/${id}`, { total_amount: amount });
  transactions.push(ctx.writeTx('W1', 'hera', 'update', t0, clock(), writeRes, ctx.BASE_AMOUNT));

  await ctx.sleep(3500);
  await ctx.call('hera', 'POST', '/api/replication/flush');

  const during = await ctx.snapshot(id);
  const outbox = await ctx.outboxFor(['hera'], id);

  await ctx.setFlag(targetShard, { block_inbound: false });
  await flushAll(ctx);
  const converged = await ctx.waitConverged(id, 15000);
  const after = converged.snapshot || await ctx.snapshot(id);
  const consistency = await ctx.consistency(id, after);

  const shardDuring = during[targetShard]?.local;
  const heraDuring = during.hera?.local;
  const pendingOrFailed = (outbox.hera || []).some((n) =>
    n.target_node === targetShard && (n.status === 'PENDING' || Number(n.attempts) > 0)
  );

  addChecks(consistency, [
    check('write on central was accepted', writeRes.ok, `hera status=${writeRes.status}`),
    check('central had new value during failure', Number(heraDuring?.value) === amount, `hera during=${val(heraDuring)}`),
    check('target shard missed the write during failure', Number(shardDuring?.value) !== amount, `${targetShard} during=${val(shardDuring)}`),
    check('outbox shows pending/attempted delivery to shard', pendingOrFailed,
      JSON.stringify((outbox.hera || []).map((n) => ({ to: n.target_node, status: n.status, attempts: n.attempts, err: n.last_error })))),
    check('shard caught up after recovery', converged.ok && Number(after[targetShard]?.local?.value) === amount,
      `${targetShard} after=${val(after[targetShard]?.local)}, converged=${converged.ok}`),
  ]);

  return {
    title: `Case 3: Central write, replication to ${targetShard} fails`,
    transactions,
    snapshots: { before, during, after },
    replication: outbox,
    consistency,
    convergence_ms: converged.waited_ms,
    notes: [
      `${targetShard}.block_inbound=true simulated shard write failure for incoming replication.`,
      `Write was issued to hera; local commit succeeded and hera queued a note for ${targetShard}.`,
      pendingOrFailed ? `Outbox note to ${targetShard} remained pending/failed while shard was unavailable.` : 'No pending/failed note observed; check worker timing.',
      converged.ok ? `${targetShard} caught up after recovery in ${converged.waited_ms} ms.` : `${targetShard} did not converge within 15s.`,
    ],
  };
}

// Case 4: shard recovers missed writes. Inject failure, do central writes, recover.
async function case4(ctx) {
  const id = ctx.id;
  const owner = ctx.cfg.ownerOf(id);
  const targetShard = owner;
  const amounts = [155.55, 166.66];
  const before = await ctx.ensureBase(id, ctx.BASE_AMOUNT);
  const clock = ctx.clock;
  const transactions = [];

  await ctx.setFlag(targetShard, { block_inbound: true });

  for (let i = 0; i < amounts.length; i++) {
    const t0 = clock();
    const res = await ctx.call('hera', 'PUT', `/api/trips/${id}`, { total_amount: amounts[i] });
    transactions.push(ctx.writeTx(`W${i + 1}`, 'hera', 'update', t0, clock(), res, i === 0 ? ctx.BASE_AMOUNT : amounts[i - 1]));
    await ctx.sleep(200);
  }

  await ctx.sleep(2000);
  await ctx.call('hera', 'POST', '/api/replication/flush');
  const during = await ctx.snapshot(id);
  const outboxDuring = await ctx.outboxFor(['hera'], id);

  await ctx.setFlag(targetShard, { block_inbound: false });
  await flushAll(ctx);
  const converged = await ctx.waitConverged(id, 15000);
  const after = converged.snapshot || await ctx.snapshot(id);
  const consistency = await ctx.consistency(id, after);

  const lastAmount = amounts[amounts.length - 1];
  const shardMissed = Number(during[targetShard]?.local?.value) !== lastAmount;
  const pendingDuring = (outboxDuring.hera || []).some((n) => n.target_node === targetShard && n.status !== 'APPLIED');

  addChecks(consistency, [
    check('both central writes were accepted', transactions.every((t) => t.status === 200),
      transactions.map((t) => `${t.tx}:${t.status}`).join(', ')),
    check(`${targetShard} missed latest write while unavailable`, shardMissed, `${targetShard} during=${val(during[targetShard]?.local)}, expected=${lastAmount}`),
    check(`outbox had undelivered notes to ${targetShard} during failure`, pendingDuring,
      (outboxDuring.hera || []).filter((n) => n.target_node === targetShard).map((n) => `${n.note_id}:${n.status}`).join(', ')),
    check(`${targetShard} recovered and applied missed writes`, converged.ok && Number(after[targetShard]?.local?.value) === lastAmount,
      `${targetShard} after=${val(after[targetShard]?.local)}`),
  ]);

  return {
    title: `Case 4: ${targetShard} recovers and applies missed writes`,
    transactions,
    snapshots: { before, during, after },
    replication: outboxDuring,
    consistency,
    convergence_ms: converged.waited_ms,
    notes: [
      `${targetShard} was unavailable (block_inbound) while two central writes were committed.`,
      `${targetShard} missed the latest value (${lastAmount}) during failure; central outbox retained pending notes.`,
      converged.ok ? `${targetShard} caught up after recovery in ${converged.waited_ms} ms.` : `${targetShard} did not converge within 15s.`,
    ],
  };
}

const implementations = {
  '1:shard-to-central': case1,
  '2:central-recovery': case2,
  '3:central-to-shard': case3,
  '4:shard-recovery': case4,
};

async function run(ctx) {
  const implementation = implementations[`${ctx.caseNo}:${ctx.variant}`];
  if (!implementation) {
    const err = new Error(`recovery case ${ctx.caseNo}/${ctx.variant} is not implemented`);
    err.status = 501;
    throw err;
  }
  const result = await implementation(ctx);
  return { schema_version: SCHEMA_VERSION, ...result };
}

module.exports = { catalog, run };