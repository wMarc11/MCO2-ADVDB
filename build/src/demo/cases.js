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
      { id: 'reverse-update', label: 'Shard updates + Read' },
    ],
  },
  {
    case: 3,
    title: 'Concurrent writes',
    description: 'Both nodes read the same version. T1 finishes its update before T2 submits a delete with its stale version.',
    default_id: 9206,
    variants: [
      { id: 'update-update', label: 'Update + Update' },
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

  // Both writers start from the same version and amount. The owner rejects
  // stale writes instead of silently replacing a newer value.
  const ownerSnapshot = before[owner] || {};
  const heraSnapshot = before.hera || {};
  const ownerRow = ownerSnapshot.local || {};
  const heraRow = heraSnapshot.local || {};
  let baseVersion = ownerRow.last_modified;
  let baseAmount = ownerRow.value;
  if (baseVersion === null || baseVersion === undefined) baseVersion = heraRow.last_modified;
  if (baseAmount === null || baseAmount === undefined) baseAmount = heraRow.value;
  baseVersion = Number(baseVersion);
  baseAmount = Number(baseAmount);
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

  // Hold replication back so the run can show the authority's changes before
  // the other holder receives them. Writes can still reach the authority.
  await Promise.all(
    writers.map((node) => ctx.setFlag(node, {
      block_outbound: true,
    })),
  );

  // Record every attempt, including writes rejected as stale.
  function recordWriteAttempt(txName, spec, response, started, ended, beforeAmount, requestedAmount, attempt) {
    const tx = ctx.writeTx(
      txName,
      spec.node,
      spec.op,
      started,
      ended,
      response,
      beforeAmount,
    );

    // A stale write stops at SELECT ... FOR UPDATE; the row update never runs.
    const responseData = response.data || {};
    tx.sql_statement = responseData.sql_statement || 'SELECT * FROM trips WHERE trip_id = ? FOR UPDATE';
    tx.sql_parameters = responseData.sql_parameters || [ctx.id];
    tx.handled_by = responseData.handled_by || owner;
    tx.requested_value = spec.op === 'delete' ? 'delete (tombstone)' : Number(requestedAmount);
    tx.requested_change = spec.delta ?? null;
    tx.operation_kind = spec.delta === undefined ? null : 'increment';
    tx.attempt = attempt;
    return tx;
  }

  async function readStep(txName, node) {
    const started = clock();
    const response = await ctx.get(node, ctx.readPath(ctx.id, ctx.isolation));
    const tx = ctx.readTx(txName, node, started, clock(), response);
    tx.sql_statement = response.data?.sql_statement || 'SELECT * FROM trips WHERE trip_id = ?';
    tx.sql_parameters = response.data?.sql_parameters || [ctx.id];
    return { response, tx };
  }

  async function runUpdateThenStaleDelete() {
    const transactions = [];

    // Both writers read the same starting version before either one writes.
    const [firstRead, secondRead] = await Promise.all([
      readStep('R1', 'hera'),
      readStep('R2', owner),
    ]);
    transactions.push(firstRead.tx, secondRead.tx);
    if (!firstRead.response.ok || firstRead.response.status !== 200) return transactions;
    if (!secondRead.response.ok || secondRead.response.status !== 200) return transactions;

    const firstRow = firstRead.response.data.row;
    const secondRow = secondRead.response.data.row;
    if (
      Number(firstRow.last_modified) !== Number(secondRow.last_modified)
      || Number(firstRow.total_amount) !== Number(secondRow.total_amount)
    ) return transactions;

    // W1 updates first and fully completes before W2 submits its delete.
    const writeStarted = clock();
    const updateResponse = await ctx.call('hera', 'PUT', `/api/trips/${ctx.id}`, {
      total_amount: 120,
      expected_last_modified: Number(firstRow.last_modified),
      isolation: ctx.isolation,
    });
    const updateTx = recordWriteAttempt(
      'W1',
      { node: 'hera', op: 'update' },
      updateResponse,
      writeStarted,
      clock(),
      Number(firstRow.total_amount),
      120,
      1,
    );
    updateTx.expected_last_modified = Number(firstRow.last_modified);
    transactions.push(updateTx);
    if (updateTx.status !== 200) return transactions;

    // W2 uses the version it read earlier, so the authority rejects it as stale.
    const deleteStarted = clock();
    const deleteResponse = await ctx.call(
      owner,
      'DELETE',
      `/api/trips/${ctx.id}?expected_last_modified=${encodeURIComponent(Number(secondRow.last_modified))}` +
        `&isolation=${encodeURIComponent(ctx.isolation)}`,
    );
    const deleteTx = recordWriteAttempt(
      'W2',
      { node: owner, op: 'delete' },
      deleteResponse,
      deleteStarted,
      clock(),
      Number(secondRow.total_amount),
      null,
      1,
    );
    deleteTx.expected_last_modified = Number(secondRow.last_modified);
    transactions.push(deleteTx);

    return transactions;
  }

  let transactions;
  if (ctx.variant === 'update-delete') {
    transactions = await runUpdateThenStaleDelete();
  } else {
    // Add + Add and Delete + Delete still start together and race on one version.
    const gate = ctx.gate();
    const tasks = ops.map((spec, index) => (async () => {
      await gate.wait();

      const started = clock();
      const expected = `expected_last_modified=${baseVersion}&isolation=${encodeURIComponent(ctx.isolation)}`;
      let requestedAmount = null;
      let requestBody = {};
      if (spec.delta === undefined) {
        requestBody = Object.assign({}, spec.body || {});
        requestedAmount = requestBody.total_amount;
      } else {
        requestedAmount = baseAmount + spec.delta;
        requestBody.total_amount = requestedAmount;
      }

      let response;
      if (spec.op === 'delete') {
        response = await ctx.call(
          spec.node,
          'DELETE',
          `/api/trips/${ctx.id}?${expected}`,
        );
      } else {
        requestBody.expected_last_modified = baseVersion;
        requestBody.isolation = ctx.isolation;
        response = await ctx.call(
          spec.node,
          'PUT',
          `/api/trips/${ctx.id}`,
          requestBody,
        );
      }

      const attempts = [];
      attempts.push(recordWriteAttempt(
        `W${index + 1}`,
        spec,
        response,
        started,
        clock(),
        baseAmount,
        requestedAmount,
        1,
      ));

      // A stale addition can safely be recalculated from the authority's value.
      if (spec.delta !== undefined && response.status === 409) {
        const latest = await ctx.get(owner, ctx.readPath(ctx.id, ctx.isolation));
        let latestRow = null;
        if (latest.ok && latest.data) latestRow = latest.data.row;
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
        attempts.push(recordWriteAttempt(
          `W${index + 1}R`,
          spec,
          retryResponse,
          retryStarted,
          clock(),
          Number(latestRow.total_amount),
          retryAmount,
          2,
        ));
      }

      return attempts;
    })());

    gate.open();

    const transactionGroups = await Promise.all(tasks);
    transactions = [];
    for (const group of transactionGroups) {
      for (const transaction of group) transactions.push(transaction);
    }
  }

  // Save the local states before allowing replication.
  const during = await ctx.snapshot(ctx.id, ctx.isolation);

  // A stale first attempt is rejected. For Add + Add, its intent is then
  // reapplied against the latest value using that value's version.
  const accepted = transactions.filter(
    (tx) => tx.op !== 'read' && tx.status === 200 && tx.last_modified !== null,
  );
  const rejected = transactions.filter((tx) => tx.op !== 'read' && tx.status === 409);

  let expectedWinner = null;
  for (const transaction of accepted) {
    expectedWinner = ctx.winnerOf(expectedWinner, transaction);
  }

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
  const heraDuring = during.hera ? during.hera.local : null;
  const ownerDuring = during[owner] ? during[owner].local : null;
  const duringDisagree = !ctx.sameLocal(heraDuring, ownerDuring);

  // Get the final local copies from both holders.
  const heraAfter = after.hera ? after.hera.local : null;
  const ownerAfter = after[owner] ? after[owner].local : null;
  const finalHolders = [heraAfter, ownerAfter];

  // Both nodes should match the latest accepted write.
  let finalMatch = Boolean(expectedWinner);
  if (expectedWinner) {
    for (const row of finalHolders) {
      if (!row || row.status !== 200) {
        finalMatch = false;
        continue;
      }
      const versionMatches = Number(row.last_modified) === Number(expectedWinner.last_modified);
      const deletionMatches = Number(row.is_deleted) === Number(expectedWinner.is_deleted);
      if (!versionMatches || !deletionMatches) finalMatch = false;
    }
  }

  // Used for the additive update check below.
  let finalValue = null;
  if (heraAfter && heraAfter.status === 200) finalValue = Number(heraAfter.value);

  const isAddAdd = ctx.variant === 'update-update';
  const isW1FirstUpdateDelete = ctx.variant === 'update-delete';
  let writeRaceName = 'exactly one concurrent write was accepted';
  let writeRacePassed = accepted.length === 1 && rejected.length === 1;
  if (isAddAdd) {
    writeRaceName = 'both additions were accepted (the stale attempt was retried)';
    writeRacePassed = accepted.length === 2 && rejected.length === 1;
  }

  let conflictName = 'the losing write got 409 instead of being silently discarded';
  let conflictPassed = rejected.length === 1;
  if (isAddAdd) {
    conflictName = 'the losing addition was retried after the version conflict';
    const retrySucceeded = transactions.some(
      (tx) => tx.attempt === 2 && tx.status === 200,
    );
    conflictPassed = rejected.length === 1 && retrySucceeded;
  }

  if (isW1FirstUpdateDelete) {
    writeRaceName = 'W1 finished its update before W2 submitted the stale delete';
    const firstRead = transactions.find((tx) => tx.tx === 'R1');
    const update = transactions.find((tx) => tx.tx === 'W1');
    const secondRead = transactions.find((tx) => tx.tx === 'R2');
    const deletion = transactions.find((tx) => tx.tx === 'W2');
    writeRacePassed = Boolean(
      firstRead && firstRead.status === 200
      && update && update.status === 200 && Number(update.after) === 120
      && secondRead && secondRead.status === 200
      && Number(secondRead.value) === baseAmount
      && Number(secondRead.last_modified) === baseVersion
      && deletion && deletion.status === 409
      && firstRead.ended_ms <= update.started_ms
      && secondRead.ended_ms <= update.started_ms
      && update.ended_ms <= deletion.started_ms,
    );

    conflictName = 'W2 was rejected because W1 had already changed the version';
    conflictPassed = Boolean(
      secondRead && deletion
      && deletion.status === 409
      && Number(deletion.expected_last_modified) === Number(secondRead.last_modified),
    );
  }

  const transactionStatuses = [];
  for (const tx of transactions) transactionStatuses.push(`${tx.tx}:${tx.status}`);
  const rejectedDetails = [];
  for (const tx of rejected) rejectedDetails.push(`${tx.tx}:${tx.status} ${tx.error || ''}`.trim());
  let conflictDetails = rejectedDetails.join(', ');
  if (!conflictDetails) conflictDetails = 'none';

  const duringStates = [];
  for (const node of writers) duringStates.push(`${node}:${describeLocalState(during, node)}`);
  let winnerDetails = 'no accepted write';
  if (expectedWinner) {
    winnerDetails = `accepted ${expectedWinner.node} ts=${expectedWinner.last_modified} deleted=${expectedWinner.is_deleted}`;
  }

  const scenarioChecks = [];
  if (isW1FirstUpdateDelete) {
    scenarioChecks.push(
      check(
        'W1 read the starting row before updating',
        transactions.some((tx) => tx.tx === 'R1' && tx.status === 200),
        `starting value=${baseAmount}, version=${baseVersion}`,
      ),
      check(
        'W1 and W2 both read the same starting version',
        transactions.some((tx) => tx.tx === 'R1' && tx.status === 200 && Number(tx.value) === baseAmount && Number(tx.last_modified) === baseVersion)
          && transactions.some((tx) => tx.tx === 'R2' && tx.status === 200 && Number(tx.value) === baseAmount && Number(tx.last_modified) === baseVersion),
        transactions.map((tx) => `${tx.tx}:${tx.status}/${tx.value ?? tx.after ?? '-'}`).join(', '),
      ),
    );
  } else {
    scenarioChecks.push(check(
      'both writes carried the same expected version',
      baseVersion >= 0,
      `expected_last_modified=${baseVersion}`,
    ));
  }

  scenarioChecks.push(
    check(
      writeRaceName,
      writeRacePassed,
      transactionStatuses.join(', '),
    ),
    check(
      conflictName,
      conflictPassed,
      conflictDetails,
    ),
    check(
      'nodes disagreed before unblocking',
      duringDisagree,
      duringStates.join(', '),
    ),
    check(
      'holders converged after unblocking',
      converged.ok,
      `${converged.waited_ms} ms`,
    ),
    check(
      'final state equals the accepted write',
      finalMatch,
      winnerDetails,
    ),
  );
  addChecks(consistency, scenarioChecks);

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
  const notes = [];
  if (isAddAdd) {
    notes.push(`Hera adds 20 and ${owner} adds 10; both begin from version ${baseVersion}.`);
  } else if (isW1FirstUpdateDelete) {
    notes.push('W1 and W2 read the same starting version before either write begins.');
    notes.push('W1 then updates total_amount to 120 and finishes before W2 submits its delete using the old version.');
  } else {
    notes.push(`Both writers read version ${baseVersion} and sent expected_last_modified=${baseVersion}.`);
  }
  notes.push(`Version-checked writes are routed to ${owner}, the row's write authority, so the row lock serializes them.`);

  if (isW1FirstUpdateDelete) {
    notes.push('W2 receives HTTP 409 because W1 already changed the row; the row stays live at 120.');
  } else if (rejected.length && isAddAdd) {
    const retry = transactions.find((tx) => tx.attempt === 2);
    const retryAmount = retry ? retry.requested_change : 0;
    notes.push(`The stale first attempt received 409, then its +${retryAmount} increment was retried against the latest value.`);
  } else if (rejected.length) {
    const losingWriters = [];
    for (const tx of rejected) losingWriters.push(tx.node);
    notes.push(`The losing writer (${losingWriters.join(', ')}) received 409, so its update was not silently lost.`);
  } else if (!isW1FirstUpdateDelete) {
    notes.push('No write was rejected; inspect authority routing and the row lock.');
  }

  if (duringDisagree) {
    const states = [];
    for (const node of writers) states.push(`${node}=${describeLocalState(during, node)}`);
    notes.push(`Before unblocking the holders disagreed (${states.join(', ')}).`);
  } else {
    notes.push('Holders did not diverge before unblocking; check the block flags and timing.');
  }

  if (expectedWinner) {
    const executor = expectedWinner.handled_by || expectedWinner.node;
    notes.push(`Accepted writer: ${expectedWinner.node} at ${expectedWinner.last_modified} (executed on ${executor}).`);
  } else {
    notes.push('No accepted writer could be determined.');
  }

  return {
    title: ctx.variant === 'update-update'
      ? 'Case 3: concurrent additions with optimistic concurrency control'
      : isW1FirstUpdateDelete
        ? 'Case 3: concurrent update and stale delete with W1 first'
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
