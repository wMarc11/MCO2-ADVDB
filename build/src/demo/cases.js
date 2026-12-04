// Scenario implementations for the concurrency lab.
// Contract: see ./contract.js. Helpers: see ./helpers.js.
// Do not edit demo_controller.js, contract.js, helpers.js, or the public UI;
// add catalog entries and implementations here and the UI picks them up.

const { SCHEMA_VERSION } = require('./contract');

// Available scenarios and their variants.
// The UI reads this catalog to determine which experiments can be run.
const catalog = [
  {
    case: 1,
    title: 'Concurrent reads',
    description: 'Two or more nodes read the same data item at the same time.',
    default_id: 9202,
    variants: [
      { id: 'default', label: 'Run Case 1' },
    ],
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
      { id: 'update-update', label: 'Add + Add' },
      { id: 'update-delete', label: 'Update + Delete' },
      { id: 'delete-delete', label: 'Delete + Delete' },
    ],
  },
];

// Adds the scenario's own checks to the consistency report.
// If any of these checks fail, the entire scenario is marked inconsistent.
function addChecks(consistency, extra) {
  consistency.checks.push(...extra);

  if (extra.some((item) => !item.pass)) {
    consistency.verdict = 'INCONSISTENT';
  }

  return consistency;
}

// Creates a consistency check with its result and explanation.
function check(name, pass, detail) {
  return {
    name,
    pass: Boolean(pass),
    detail,
  };
}

// Gets a readable description of a node's local copy.
// This is mainly used when comparing the nodes before replication resumes.
function describeLocalState(snapshot, node) {
  const local = snapshot[node]?.local;

  if (local?.status !== 200) {
    return `status ${local?.status}`;
  }

  return local.is_deleted ? 'deleted' : local.value;
}

// CASE 1: CONCURRENT READS

async function case1(ctx) {
  // Make sure the trip exists and has the expected starting value.
  const before = await ctx.ensureBase(ctx.id, ctx.BASE_AMOUNT);

  const gate = ctx.gate();
  const clock = ctx.clock;

  // Each node waits at the same gate before sending its read request.
  // This allows the requests to start as close together as possible.
  const tasks = ctx.NODES.map((node, index) => (async () => {
    await gate.wait();

    const started = clock();
    const response = await ctx.get(node, ctx.readPath(ctx.id, ctx.isolation));

    // Record the read request along with its execution time and result.
    return {
      ...ctx.readTx(
        `R${index + 1}`,
        node,
        started,
        clock(),
        response,
      ),
      sql_statement: response.data?.sql_statement || 'SELECT * FROM trips WHERE trip_id = ?',
      sql_parameters: response.data?.sql_parameters || [ctx.id],
    };
  })());

  // Release all waiting nodes so they can perform their reads.
  gate.open();

  const transactions = await Promise.all(tasks);

  // Get the final state and run the shared consistency checks.
  const after = await ctx.snapshot(ctx.id, ctx.isolation);
  const consistency = await ctx.consistency(ctx.id, after);

  // Check whether every node successfully read the same value.
  const reads = transactions.filter((tx) => tx.op === 'read');
  const allOk = reads.every((tx) => tx.status === 200);

  const values = reads.map((tx) => Number(tx.value));
  const allEqual = values.every((value) => value === values[0]);

  const owner = ctx.cfg.ownerOf(ctx.id);

  addChecks(consistency, [
    check(
      'all concurrent reads returned 200',
      allOk,
      reads.map((tx) => `${tx.node}:${tx.status}`).join(', '),
    ),
    check(
      'all concurrent reads returned the same value',
      allEqual,
      values.join(', '),
    ),
    // Requests made through non-owner nodes should still be handled
    // by the correct owner because of the forwarding mechanism.
    check(
      `non-owner reads were served by ${owner}`,
      reads
        .filter((tx) => tx.node !== 'hera')
        .every((tx) => tx.served_by === owner),
      reads.map((tx) => `${tx.node}->${tx.served_by}`).join(', '),
    ),
  ]);

  return {
    title: 'Case 1: concurrent reads of the same item',
    transactions,
    snapshots: {
      before,
      during: null,
      after,
    },
    replication: {},
    consistency,
    notes: [
      'All three reads were released from one in-process barrier.',
      'Athena and Artemis forward to the owning shard, so served_by shows location transparency.',
      'No write happened, so any difference between the reads would be a bug.',
    ],
  };
}

// CASE 2: ONE WRITER, CONCURRENT READERS

async function case2(ctx) {
  const before = await ctx.ensureBase(ctx.id, ctx.BASE_AMOUNT);
  const owner = ctx.cfg.ownerOf(ctx.id);

  // Normally Hera performs the write.
  // In the reverse-update variant, the actual shard owner performs it instead.
  const writer = ctx.variant === 'reverse-update'
    ? owner
    : 'hera';

  // Every node except the writer will try to read the same trip.
  const readers = ctx.NODES.filter((node) => node !== writer);

  // Choose whether the writer updates the amount or deletes the trip.
  const op = ctx.variant === 'write-delete'
    ? 'delete'
    : 'update';

  const amount = 200;
  const clock = ctx.clock;

  // Temporarily stop the writer from sending its changes to other nodes.
  // This creates a replication delay so readers can still see the old data.
  await ctx.setFlag(writer, {
    block_outbound: true,
  });

  const gate = ctx.gate();
  let writeRes = null;

  // The writer performs its operation after the gate is released.
  const writeTask = (async () => {
    await gate.wait();

    const started = clock();

    writeRes = op === 'delete'
      ? await ctx.call(
        writer,
        'DELETE',
        `/api/trips/${ctx.id}?isolation=${encodeURIComponent(ctx.isolation)}`,
      )
      : await ctx.call(
        writer,
        'PUT',
        `/api/trips/${ctx.id}`,
        { total_amount: amount, isolation: ctx.isolation },
      );

    return {
      ...ctx.writeTx(
        'W1',
        writer,
        op,
        started,
        clock(),
        writeRes,
        ctx.BASE_AMOUNT,
      ),
      sql_statement: writeRes.data?.sql_statement || null,
      sql_parameters: writeRes.data?.sql_parameters || null,
      requested_value: op === 'delete' ? 'delete (tombstone)' : amount,
    };
  })();

  // The other nodes read the same item while the writer is working.
  const readTasks = readers.map((node, index) => (async () => {
    await gate.wait();

    // Give the writer a short head start so the read can observe
    // the old value while replication is still blocked.
    await ctx.sleep(5);

    const started = clock();
    const response = await ctx.get(node, ctx.readPath(ctx.id, ctx.isolation));

    return {
      ...ctx.readTx(
        `R${index + 1}`,
        node,
        started,
        clock(),
        response,
      ),
      sql_statement: response.data?.sql_statement || 'SELECT * FROM trips WHERE trip_id = ?',
      sql_parameters: response.data?.sql_parameters || [ctx.id],
    };
  })());

  // Start the writer and readers together.
  gate.open();

  const transactions = await Promise.all([
    writeTask,
    ...readTasks,
  ]);

  // Check read-your-write behavior.
  // Even though replication is blocked, the writer should already
  // be able to see its own update or delete.
  {
    const started = clock();
    const response = await ctx.get(writer, ctx.readPath(ctx.id, ctx.isolation));

    transactions.push(
      {
        ...ctx.readTx(
          `R${readers.length + 1}`,
          writer,
          started,
          clock(),
          response,
        ),
        sql_statement: response.data?.sql_statement || 'SELECT * FROM trips WHERE trip_id = ?',
        sql_parameters: response.data?.sql_parameters || [ctx.id],
      },
    );
  }

  // Capture the state while the other nodes may still have stale data.
  const during = await ctx.snapshot(ctx.id, ctx.isolation);

  // Re-enable replication so the writer's changes can reach the other nodes.
  await ctx.setFlag(writer, {
    block_outbound: false,
  });

  // Wait until the nodes have the same data again.
  const converged = await ctx.waitConverged(ctx.id, 15000, ctx.isolation);

  const after = converged.snapshot
    || await ctx.snapshot(ctx.id, ctx.isolation);

  const consistency = await ctx.consistency(ctx.id, after);

  // Separate the write transaction from the concurrent read transactions.
  const write = transactions.find((tx) => tx.tx === 'W1');

  const concurrentReads = transactions.filter(
    (tx) => tx.op === 'read' && tx.node !== writer,
  );

  // A stale read means the reader still sees the original value.
  // For a delete, a stale read means the trip is still accessible.
  const staleReads = concurrentReads.filter((tx) => {
    if (op === 'delete') {
      return tx.status === 200;
    }

    return Number(tx.value) === ctx.BASE_AMOUNT;
  });

  // Find the read performed by the writer itself.
  const ownRead = transactions.find(
    (tx) => tx.op === 'read' && tx.node === writer,
  );

  addChecks(consistency, [
    check(
      'the writer accepted the change',
      write?.status === 200,
      `${writer}:${write?.status}`,
    ),
    check(
      'at least one concurrent reader saw the old value',
      staleReads.length > 0,
      staleReads
        .map((tx) => `${tx.node}:${tx.status}/${tx.value}`)
        .join(', ') || 'none',
    ),
    check(
      'the writer reads its own write',
      op === 'delete'
        ? ownRead?.status === 404
        : Number(ownRead?.value) === amount,
      `${writer}: ${ownRead?.status}/${ownRead?.value}`,
    ),
    check(
      'holders converged after unblocking',
      converged.ok,
      `${converged.waited_ms} ms`,
    ),
  ]);

  // Retrieve the replication record created by the writer.
  // The note ID is used to identify the corresponding outbox entry.
  const replication = writeRes
    && writeRes.ok
    && writeRes.data.note_id
    ? await ctx.outboxFor(
      [writer],
      ctx.id,
      [{
        node: writer,
        note_id: writeRes.data.note_id,
      }],
    )
    : {};

  return {
    title: `Case 2: ${op === 'delete' ? 'delete' : 'update'} on ${writer} while the others read`,
    transactions,
    snapshots: {
      before,
      during,
      after,
    },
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

// CASE 3: CONCURRENT WRITES (LOST-UPDATE PREVENTION)

async function case3(ctx) {
  const before = await ctx.ensureBase(ctx.id, ctx.BASE_AMOUNT);
  const owner = ctx.cfg.ownerOf(ctx.id);

  // Hera and the shard owner submit writes on the same item.
  const writers = ['hera', owner];
  const clock = ctx.clock;

  // Both writers read the same version before the race. Sending it as
  // expected_last_modified makes the second committer fail with 409 instead of
  // silently overwriting the first one (the classic lost update).
  const baseVersion = Number(
    before[owner]?.local?.last_modified
      ?? before.hera?.local?.last_modified,
  );
  const baseAmount = Number(
    before[owner]?.local?.value
      ?? before.hera?.local?.value,
  );
  if (!Number.isSafeInteger(baseVersion)) {
    throw new Error('could not read the base last_modified for the OCC scenario');
  }

  // Define the operations based on the selected variant.
  // Each writer has its own operation and, if needed, its own update value.
  let ops;

  if (ctx.variant === 'update-update') {
    ops = [
      {
        node: 'hera',
        op: 'update',
        delta: 20,
      },
      {
        node: owner,
        op: 'update',
        delta: 10,
      },
    ];
  } else if (ctx.variant === 'update-delete') {
    ops = [
      {
        node: 'hera',
        op: 'update',
        body: { total_amount: 120 },
      },
      {
        node: owner,
        op: 'delete',
      },
    ];
  } else {
    ops = [
      {
        node: 'hera',
        op: 'delete',
      },
      {
        node: owner,
        op: 'delete',
      },
    ];
  }

  // Keep the authority's outbound stream blocked so hera still shows the old
  // version while the conflict is resolved. Inbound stays open so the two
  // version-checked writes can reach the authority and race for the row lock.
  await Promise.all(
    writers.map((node) => ctx.setFlag(node, {
      block_outbound: true,
    })),
  );

  const gate = ctx.gate();

  // Run both write operations at the same time.
  const tasks = ops.map((spec, index) => (async () => {
    await gate.wait();

    const started = clock();
    const expected = `expected_last_modified=${baseVersion}&isolation=${encodeURIComponent(ctx.isolation)}`;
    const requestedAmount = spec.delta === undefined
      ? spec.body?.total_amount
      : baseAmount + spec.delta;

    const response = spec.op === 'delete'
      ? await ctx.call(
        spec.node,
        'DELETE',
        `/api/trips/${ctx.id}?${expected}`,
      )
      : await ctx.call(
        spec.node,
        'PUT',
        `/api/trips/${ctx.id}`,
        {
          ...(spec.delta === undefined ? spec.body : { total_amount: requestedAmount }),
          expected_last_modified: baseVersion,
          isolation: ctx.isolation,
        },
      );

    const attempts = [{
      ...ctx.writeTx(
        `W${index + 1}`,
        spec.node,
        spec.op,
        started,
        clock(),
        response,
        baseAmount,
      ),
      sql_statement: response.data?.sql_statement || 'SELECT * FROM trips WHERE trip_id = ? FOR UPDATE',
      sql_parameters: response.data?.sql_parameters || [ctx.id],
      handled_by: response.data?.handled_by || owner,
      requested_value: spec.op === 'delete' ? 'delete (tombstone)' : Number(requestedAmount),
      requested_change: spec.delta ?? null,
      operation_kind: spec.delta === undefined ? null : 'increment',
      attempt: 1,
    }];

    // If this increment lost the first version check, read from the authority.
    // Hera's local copy is intentionally stale while outbound replication is
    // blocked, so reading through the writer could return the old version.
    if (spec.delta !== undefined && response.status === 409) {
      const latest = await ctx.get(owner, ctx.readPath(ctx.id, ctx.isolation));
      const latestRow = latest.ok ? latest.data?.row : null;
      if (!latestRow || Number(latestRow.is_deleted) !== 0) {
        return attempts;
      }
      const retryStarted = clock();
      const retryAmount = Number(latestRow.total_amount) + spec.delta;
      const retryVersion = Number(latestRow.last_modified);
      const retryResponse = await ctx.call(
        spec.node,
        'PUT',
        `/api/trips/${ctx.id}`,
        {
          total_amount: retryAmount,
          expected_last_modified: retryVersion,
          isolation: ctx.isolation,
        },
      );
      attempts.push({
        ...ctx.writeTx(
          `W${index + 1}R`,
          spec.node,
          'update',
          retryStarted,
          clock(),
          retryResponse,
          Number(latestRow.total_amount),
        ),
        sql_statement: retryResponse.data?.sql_statement || 'SELECT * FROM trips WHERE trip_id = ? FOR UPDATE',
        sql_parameters: retryResponse.data?.sql_parameters || [ctx.id],
        handled_by: retryResponse.data?.handled_by || owner,
        requested_value: retryAmount,
        requested_change: spec.delta,
        operation_kind: 'increment',
        attempt: 2,
      });
    }

    return attempts;
  })());

  gate.open();

  const transactions = (await Promise.all(tasks)).flat();

  // Save the local states before allowing replication.
  const during = await ctx.snapshot(ctx.id, ctx.isolation);

  // A stale first attempt is rejected. For Add + Add, its intent is then
  // reapplied against the latest value using that value's version.
  const accepted = transactions
    .filter((tx) => tx.status === 200 && tx.last_modified !== null)
    .map((tx) => ({
      ...tx,
      last_modified: Number(tx.last_modified),
    }));
  const rejected = transactions.filter((tx) => tx.status === 409);

  const expectedWinner = accepted.reduce(
    (a, b) => ctx.winnerOf(a, b),
    null,
  );

  // Allow both nodes to send their pending replication records.
  await Promise.all(
    writers.map((node) => ctx.setFlag(node, {
      block_outbound: false,
    })),
  );

  // Wait for both copies to settle on the same version.
  const converged = await ctx.waitConverged(ctx.id, 15000, ctx.isolation);

  const after = converged.snapshot
    || await ctx.snapshot(ctx.id, ctx.isolation);

  const consistency = await ctx.consistency(ctx.id, after);

  // Check whether the nodes had different local states before replication.
  const duringDisagree = !ctx.sameLocal(
    during.hera?.local,
    during[owner]?.local,
  );

  // Get the final local copies from both holders.
  const finalHolders = [
    after.hera?.local,
    after[owner]?.local,
  ];

  // Both nodes should match the latest accepted write.
  const finalMatch = Boolean(expectedWinner)
    && finalHolders.every((row) => (
      row.status === 200
      && Number(row.last_modified) === Number(expectedWinner.last_modified)
      && Number(row.is_deleted) === Number(expectedWinner.is_deleted)
    ));

  // Used for the additive update check below.
  const finalValue = after.hera?.local?.status === 200
    ? Number(after.hera.local.value)
    : null;

  addChecks(consistency, [
    check(
      'both writes carried the same expected version',
      baseVersion >= 0,
      `expected_last_modified=${baseVersion}`,
    ),
    check(
      ctx.variant === 'update-update'
        ? 'both additions were accepted (the stale attempt was retried)'
        : 'exactly one concurrent write was accepted',
      ctx.variant === 'update-update'
        ? accepted.length === 2 && rejected.length === 1
        : accepted.length === 1 && rejected.length === 1,
      transactions.map((tx) => `${tx.tx}:${tx.status}`).join(', '),
    ),
    check(
      ctx.variant === 'update-update'
        ? 'the losing addition was retried after the version conflict'
        : 'the losing write got 409 instead of being silently discarded',
      rejected.length === 1
        && (ctx.variant !== 'update-update' || transactions.some((tx) => tx.attempt === 2 && tx.status === 200)),
      rejected
        .map((tx) => `${tx.tx}:${tx.status} ${tx.error || ''}`.trim())
        .join(', ') || 'none',
    ),
    check(
      'nodes disagreed before unblocking',
      duringDisagree,
      writers
        .map((node) => `${node}:${describeLocalState(during, node)}`)
        .join(', '),
    ),
    check(
      'holders converged after unblocking',
      converged.ok,
      `${converged.waited_ms} ms`,
    ),
    check(
      'final state equals the accepted write',
      finalMatch,
      expectedWinner
        ? `accepted ${expectedWinner.node} ts=${expectedWinner.last_modified} deleted=${expectedWinner.is_deleted}`
        : 'no accepted write',
    ),
  ]);

  if (ctx.variant === 'update-update') {
    const expectedTotal = baseAmount + 30;
    addChecks(consistency, [
      check(
        'final value includes both additions',
        finalValue === expectedTotal,
        `starting value=${expectedTotal - 30}, additions=20+10, final=${finalValue}`,
      ),
    ]);
  }

  // Collect the note IDs created by the accepted writer. The note is stored on
  // the node that executed the write (handled_by), which may differ from the
  // node that received the HTTP request.
  const noteKeys = accepted
    .filter((tx) => tx.note_id)
    .map((tx) => ({
      node: tx.handled_by || tx.node,
      note_id: tx.note_id,
    }));

  const replication = await ctx.outboxFor(
    writers,
    ctx.id,
    noteKeys,
  );

  // Summarize what happened during the experiment.
  const notes = [
    ctx.variant === 'update-update'
      ? `Hera adds 20 and ${owner} adds 10; both begin from version ${baseVersion}.`
      : `Both writers read version ${baseVersion} and sent expected_last_modified=${baseVersion}.`,
    `Version-checked writes are routed to ${owner}, the row's write authority, so the row lock serializes them.`,
    rejected.length && ctx.variant === 'update-update'
      ? `The stale first attempt received 409, then its +${transactions.find((tx) => tx.attempt === 2)?.requested_change ?? 0} increment was retried against the latest value.`
      : rejected.length
        ? `The losing writer (${rejected.map((tx) => tx.node).join(', ')}) received 409, so its update was not silently lost.`
      : 'No write was rejected; inspect authority routing and the row lock.',
    duringDisagree
      ? `Before unblocking the holders disagreed (${writers
        .map((node) => `${node}=${describeLocalState(during, node)}`)
        .join(', ')}).`
      : 'Holders did not diverge before unblocking; check the block flags and timing.',
    expectedWinner
      ? `Accepted writer: ${expectedWinner.node} at ${expectedWinner.last_modified} (executed on ${expectedWinner.handled_by || expectedWinner.node}).`
      : 'No accepted writer could be determined.',
  ];

  return {
    title: ctx.variant === 'update-update'
      ? 'Case 3: concurrent additions with optimistic concurrency control'
      : `Case 3: ${ctx.variant.replace('-', ' vs ')} with optimistic concurrency control`,
    transactions,
    snapshots: {
      before,
      during,
      after,
    },
    replication,
    consistency,
    convergence_ms: converged.waited_ms,
    expected_winner: expectedWinner
      ? {
        node: expectedWinner.node,
        op: expectedWinner.op,
        last_modified: expectedWinner.last_modified,
        last_origin: expectedWinner.last_origin,
        handled_by: expectedWinner.handled_by || expectedWinner.node,
        after: expectedWinner.after,
        is_deleted: expectedWinner.is_deleted,
      }
      : null,
    during_disagreed: duringDisagree,
    occ: {
      expected_last_modified: baseVersion,
      accepted: accepted.map((tx) => ({ node: tx.node, handled_by: tx.handled_by || tx.node })),
      rejected: rejected.map((tx) => ({ node: tx.node, status: tx.status, error: tx.error || null })),
    },
    notes,
  };
}

// Maps each case and variant to its corresponding implementation.
// Variants that share the same general behavior use the same function.

const implementations = {
  '1:default': case1,

  '2:write-update': case2,
  '2:write-delete': case2,
  '2:reverse-update': case2,

  '3:update-update': case3,
  '3:update-delete': case3,
  '3:delete-delete': case3,
};

// Called by the controller whenever a scenario is selected.
// It finds the correct implementation and returns its results.

async function run(ctx) {
  const implementation = implementations[
    `${ctx.caseNo}:${ctx.variant}`
  ];

  // Return a 501 error if the requested case and variant
  // do not have a corresponding implementation.
  if (!implementation) {
    const err = new Error(
      `case ${ctx.caseNo}/${ctx.variant} is not implemented yet`,
    );

    err.status = 501;
    throw err;
  }

  const result = await implementation(ctx);

  // Include the schema version so the controller knows
  // which result format this implementation follows.
  return {
    schema_version: SCHEMA_VERSION,
    ...result,
  };
}

module.exports = {
  catalog,
  run,
};
