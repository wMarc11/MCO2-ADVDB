// OWNER: concurrency member.
// Scenario implementations for the concurrency lab.
// Contract: see ./contract.js. Helpers: see ./helpers.js.
// Do not edit demo_controller.js, contract.js, helpers.js, or the public UI;
// add catalog entries and implementations here and the UI picks them up.
const { SCHEMA_VERSION } = require('./contract');

const catalog = [
  {
    case: 1,
    title: 'Concurrent reads',
    description: 'Two or more nodes read the same data item at the same time.',
    default_id: 9202,
    variants: [{ id: 'default', label: 'Run Case 1' }],
  },
  {
    case: 2,
    title: 'Read while writing',
    description: 'One node updates or deletes while the others read the same item.',
    default_id: 9204,
    variants: [
      { id: 'write-update', label: 'Update + Read' },
      { id: 'write-delete', label: 'Delete + Read' },
      { id: 'reverse-update', label: 'Shard writes + Read' },
    ],
  },
  {
    case: 3,
    title: 'Concurrent writes',
    description: 'Two or more nodes update or delete the same item at the same time.',
    default_id: 9206,
    variants: [
      { id: 'update-update', label: 'Update + Update' },
      { id: 'update-delete', label: 'Update + Delete' },
      { id: 'delete-delete', label: 'Delete + Delete' },
    ],
  },
];

// Adds case-specific assertions to the shared consistency report and makes the
// verdict reflect them.
function addChecks(consistency, extra) {
  consistency.checks.push(...extra);
  if (extra.some((item) => !item.pass)) consistency.verdict = 'INCONSISTENT';
  return consistency;
}

function check(name, pass, detail) {
  return { name, pass: Boolean(pass), detail };
}

function holderValues(snap, id) {
  const owner = id % 2 === 0 ? 'artemis' : 'athena';
  return [snap.hera, snap[owner]];
}

// Case 1: concurrent reads of one item.
async function case1(ctx) {
  const before = await ctx.ensureBase(ctx.id, ctx.BASE_AMOUNT);
  const gate = ctx.gate();
  const clock = ctx.clock;

  const tasks = ctx.NODES.map((node, index) => (async () => {
    await gate.wait();
    const started = clock();
    const res = await ctx.get(node, `/api/trips/${ctx.id}`);
    return ctx.readTx(`R${index + 1}`, node, started, clock(), res);
  })());

  gate.open();
  const transactions = await Promise.all(tasks);
  const after = await ctx.snapshot(ctx.id);
  const consistency = await ctx.consistency(ctx.id, after);

  const reads = transactions.filter((tx) => tx.op === 'read');
  const allOk = reads.every((tx) => tx.status === 200);
  const values = reads.map((tx) => Number(tx.value));
  const allEqual = values.every((value) => value === values[0]);
  const owner = ctx.cfg.ownerOf(ctx.id);

  addChecks(consistency, [
    check('all concurrent reads returned 200', allOk, reads.map((tx) => `${tx.node}:${tx.status}`).join(', ')),
    check('all concurrent reads returned the same value', allEqual, values.join(', ')),
    check(
      `non-owner reads were served by ${owner}`,
      reads.filter((tx) => tx.node !== 'hera').every((tx) => tx.served_by === owner),
      reads.map((tx) => `${tx.node}->${tx.served_by}`).join(', ')
    ),
  ]);

  return {
    title: 'Case 1: concurrent reads of the same item',
    transactions,
    snapshots: { before, during: null, after },
    replication: {},
    consistency,
    notes: [
      'All three reads were released from one in-process barrier.',
      'Athena and Artemis forward to the owning shard, so served_by shows location transparency.',
      'No write happened, so any difference between the reads would be a bug.',
    ],
  };
}

// Case 2: one writer, concurrent readers.
async function case2(ctx) {
  const before = await ctx.ensureBase(ctx.id, ctx.BASE_AMOUNT);
  const owner = ctx.cfg.ownerOf(ctx.id);
  const writer = ctx.variant === 'reverse-update' ? owner : 'hera';
  const readers = ctx.NODES.filter((node) => node !== writer);
  const op = ctx.variant === 'write-delete' ? 'delete' : 'update';
  const amount = 200;
  const clock = ctx.clock;

  // Block the writer's outbound queue so no reader can see the change until the
  // experiment says so. This makes the stale window deterministic.
  await ctx.setFlag(writer, { block_outbound: true });

  const gate = ctx.gate();
  let writeRes = null;

  const writeTask = (async () => {
    await gate.wait();
    const started = clock();
    writeRes = op === 'delete'
      ? await ctx.call(writer, 'DELETE', `/api/trips/${ctx.id}`)
      : await ctx.call(writer, 'PUT', `/api/trips/${ctx.id}`, { total_amount: amount });
    return ctx.writeTx('W1', writer, op, started, clock(), writeRes, ctx.BASE_AMOUNT);
  })();

  const readTasks = readers.map((node, index) => (async () => {
    await gate.wait();
    await ctx.sleep(5);
    const started = clock();
    const res = await ctx.get(node, `/api/trips/${ctx.id}`);
    return ctx.readTx(`R${index + 1}`, node, started, clock(), res);
  })());

  gate.open();
  const transactions = await Promise.all([writeTask, ...readTasks]);

  // Read-your-write on the writer while replication is still blocked.
  {
    const started = clock();
    const res = await ctx.get(writer, `/api/trips/${ctx.id}`);
    transactions.push(ctx.readTx(`R${readers.length + 1}`, writer, started, clock(), res));
  }

  const during = await ctx.snapshot(ctx.id);

  await ctx.setFlag(writer, { block_outbound: false });
  const converged = await ctx.waitConverged(ctx.id, 15000);
  const after = converged.snapshot || await ctx.snapshot(ctx.id);
  const consistency = await ctx.consistency(ctx.id, after);

  const write = transactions.find((tx) => tx.tx === 'W1');
  const concurrentReads = transactions.filter((tx) => tx.op === 'read' && tx.node !== writer);
  const staleReads = concurrentReads.filter((tx) => (op === 'delete'
    ? tx.status === 200
    : Number(tx.value) === ctx.BASE_AMOUNT));
  const ownRead = transactions.find((tx) => tx.op === 'read' && tx.node === writer);

  addChecks(consistency, [
    check('the writer accepted the change', write?.status === 200, `${writer}:${write?.status}`),
    check(
      'at least one concurrent reader saw the old value',
      staleReads.length > 0,
      staleReads.map((tx) => `${tx.node}:${tx.status}/${tx.value}`).join(', ') || 'none'
    ),
    check(
      'the writer reads its own write',
      op === 'delete' ? ownRead?.status === 404 : Number(ownRead?.value) === amount,
      `${writer}: ${ownRead?.status}/${ownRead?.value}`
    ),
    check('holders converged after unblocking', converged.ok, `${converged.waited_ms} ms`),
  ]);

  const replication = writeRes && writeRes.ok && writeRes.data.note_id
    ? await ctx.outboxFor([writer], ctx.id, [{ node: writer, note_id: writeRes.data.note_id }])
    : {};

  return {
    title: `Case 2: ${op === 'delete' ? 'delete' : 'update'} on ${writer} while the others read`,
    transactions,
    snapshots: { before, during, after },
    replication,
    consistency,
    convergence_ms: converged.waited_ms,
    notes: [
      `${writer} had block_outbound=true during the window, so replication was delayed on purpose.`,
      converged.ok
        ? `Holders converged ${converged.waited_ms} ms after unblocking.`
        : 'Holders did not converge within 15000 ms; inspect the outbox and node flags.',
      op === 'delete'
        ? 'Delete is a tombstone (is_deleted=1); the public read returns 404 after it arrives.'
        : 'Readers can observe the old value during replication lag; the writer sees its own write immediately.',
    ],
  };
}

// Case 3: two real writers on the same item.
async function case3(ctx) {
  const before = await ctx.ensureBase(ctx.id, ctx.BASE_AMOUNT);
  const owner = ctx.cfg.ownerOf(ctx.id);
  const writers = ['hera', owner];
  const clock = ctx.clock;

  const ops = ctx.variant === 'update-update'
    ? [{ node: 'hera', op: 'update', body: { total_amount: 120 } }, { node: owner, op: 'update', body: { total_amount: 90 } }]
    : ctx.variant === 'update-delete'
      ? [{ node: 'hera', op: 'update', body: { total_amount: 120 } }, { node: owner, op: 'delete' }]
      : [{ node: 'hera', op: 'delete' }, { node: owner, op: 'delete' }];

  // Block both writers so neither note can arrive before both writes exist.
  await Promise.all(writers.map((node) => ctx.setFlag(node, { block_outbound: true })));

  const gate = ctx.gate();
  const tasks = ops.map((spec, index) => (async () => {
    await gate.wait();
    const started = clock();
    const res = spec.op === 'delete'
      ? await ctx.call(spec.node, 'DELETE', `/api/trips/${ctx.id}`)
      : await ctx.call(spec.node, 'PUT', `/api/trips/${ctx.id}`, spec.body);
    return ctx.writeTx(`W${index + 1}`, spec.node, spec.op, started, clock(), res, ctx.BASE_AMOUNT);
  })());

  gate.open();
  const transactions = await Promise.all(tasks);
  const during = await ctx.snapshot(ctx.id);

  // The winner comes from the write responses, never from a later read.
  const candidates = transactions
    .filter((tx) => tx.status === 200 && tx.last_modified !== null)
    .map((tx) => ({ ...tx, last_modified: Number(tx.last_modified) }));
  const expectedWinner = candidates.reduce((a, b) => ctx.winnerOf(a, b), null);

  await Promise.all(writers.map((node) => ctx.setFlag(node, { block_outbound: false })));
  const converged = await ctx.waitConverged(ctx.id, 15000);
  const after = converged.snapshot || await ctx.snapshot(ctx.id);
  const consistency = await ctx.consistency(ctx.id, after);

  const duringDisagree = !ctx.sameLocal(during.hera?.local, during[owner]?.local);
  const finalHolders = [after.hera?.local, after[owner]?.local];
  const finalMatch = Boolean(expectedWinner) && finalHolders.every((row) => row.status === 200
    && Number(row.last_modified) === Number(expectedWinner.last_modified)
    && Number(row.is_deleted) === Number(expectedWinner.is_deleted));
  const finalValue = after.hera?.local?.status === 200 ? Number(after.hera.local.value) : null;

  addChecks(consistency, [
    check('both writes were accepted', transactions.every((tx) => tx.status === 200), transactions.map((tx) => `${tx.node}:${tx.status}`).join(', ')),
    check(
      'nodes disagreed before unblocking (no cross-node lock)',
      duringDisagree,
      writers.map((node) => `${node}:${during[node]?.local?.status === 200
        ? (during[node].local.is_deleted ? 'deleted' : during[node].local.value)
        : `status ${during[node]?.local?.status}`}`).join(', ')
    ),
    check('holders converged after unblocking', converged.ok, `${converged.waited_ms} ms`),
    check(
      'final state equals the last writer',
      finalMatch,
      expectedWinner
        ? `expected ${expectedWinner.node} ts=${expectedWinner.last_modified} deleted=${expectedWinner.is_deleted}`
        : 'no winner recorded'
    ),
  ]);

  if (ctx.variant === 'update-update') {
    addChecks(consistency, [
      check('LWW kept one absolute value, not the arithmetic sum', finalValue !== 110, `final=${finalValue}`),
    ]);
  }

  const noteKeys = transactions.filter((tx) => tx.note_id).map((tx) => ({ node: tx.node, note_id: tx.note_id }));
  const replication = await ctx.outboxFor(writers, ctx.id, noteKeys);

  const notes = [
    'Both writers had block_outbound=true, which forces a real cross-node conflict window.',
    duringDisagree
      ? `Before unblocking the holders disagreed (${writers.map((node) => `${node}=${during[node]?.local?.status === 200
        ? (during[node].local.is_deleted ? 'deleted' : during[node].local.value)
        : `status ${during[node]?.local?.status}`}`).join(', ')}), proving there is no cross-node lock.`
      : 'Holders did not diverge before unblocking; check the block flags and timing.',
    expectedWinner
      ? `Winner by max(last_modified, last_origin): ${expectedWinner.last_origin} at ${expectedWinner.last_modified}.`
      : 'No winner could be computed from the write responses.',
    ctx.variant === 'update-update'
      ? 'This is conflict resolution, not prevention: one delta is discarded.'
      : 'A delete is a tombstone; the newest timestamp decides whether the row is deleted or resurrected.',
  ];

  return {
    title: `Case 3: ${ctx.variant.replace('-', ' vs ')} on the same item`,
    transactions,
    snapshots: { before, during, after },
    replication,
    consistency,
    convergence_ms: converged.waited_ms,
    expected_winner: expectedWinner
      ? {
        node: expectedWinner.node,
        op: expectedWinner.op,
        last_modified: expectedWinner.last_modified,
        last_origin: expectedWinner.last_origin,
        after: expectedWinner.after,
        is_deleted: expectedWinner.is_deleted,
      }
      : null,
    during_disagreed: duringDisagree,
    notes,
  };
}

const implementations = {
  '1:default': case1,
  '2:write-update': case2,
  '2:write-delete': case2,
  '2:reverse-update': case2,
  '3:update-update': case3,
  '3:update-delete': case3,
  '3:delete-delete': case3,
};

async function run(ctx) {
  const implementation = implementations[`${ctx.caseNo}:${ctx.variant}`];
  if (!implementation) {
    const err = new Error(`case ${ctx.caseNo}/${ctx.variant} is not implemented yet`);
    err.status = 501;
    throw err;
  }
  const result = await implementation(ctx);
  return { schema_version: SCHEMA_VERSION, ...result };
}

module.exports = { catalog, run };
