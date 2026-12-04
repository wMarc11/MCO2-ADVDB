// End-to-end replication simulation against three real HTTP servers.
//
// Each server is spawned with scripts/memory-db-hook.js, so it has its own
// in-memory database instead of MySQL. The HTTP API, ownership checks, outbox,
// worker, retries, forwarding, and read failover are all exercised normally.
//
// Usage:
//   npm run test:cluster
//   npm run test:cluster -- --runs=3
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const HOOK = path.join(__dirname, 'memory-db-hook.js');
const TOKEN = 'test-token';
const BASE_PORT = Number(process.env.TEST_BASE_PORT || 3100);
const NODES = ['hera', 'artemis', 'athena'];
const runs = Number((process.argv.find((a) => a.startsWith('--runs=')) || '--runs=1').slice(7));

let URLS = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

async function call(node, method, endpoint, body) {
  const headers = { 'content-type': 'application/json' };
  if (endpoint.startsWith('/internal')) headers['x-internal-token'] = TOKEN;

  const res = await fetch(`${URLS[node]}${endpoint}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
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

const trip = (extra = {}) => ({
  vendor_name: 'Helix',
  tpep_pickup_datetime: '2025-01-04 08:00:00',
  tpep_dropoff_datetime: '2025-01-04 08:20:00',
  trip_distance: 1.5,
  total_amount: 10,
  ...extra,
});

async function getRow(node, id) {
  const res = await call(node, 'GET', `/api/trips/${id}`);
  return res.status === 200 ? res.body.row : null;
}

async function flushAll() {
  for (const node of NODES) {
    await call(node, 'POST', '/api/replication/flush');
  }
}

async function until(fn, label, tries = 40) {
  for (let i = 0; i < tries; i++) {
    await flushAll();
    if (await fn()) return;
    await sleep(150);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

async function setState(node, flags) {
  await call(node, 'POST', '/api/node-state', flags);
}

async function reset() {
  for (const node of NODES) {
    await setState(node, { block_inbound: false, block_outbound: false });
  }
}

function urlsFor(run) {
  const base = BASE_PORT + run * 10;
  return {
    hera: `http://127.0.0.1:${base}`,
    artemis: `http://127.0.0.1:${base + 1}`,
    athena: `http://127.0.0.1:${base + 2}`,
  };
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

async function startCluster(urls) {
  const handles = [];

  for (const node of NODES) {
    const port = new URL(urls[node]).port;
    const child = spawn(
      process.execPath,
      ['--require', HOOK, path.join(ROOT, 'src', 'server.js')],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          NODE_ID: node,
          PORT: port,
          URL_HERA: urls.hera,
          URL_ARTEMIS: urls.artemis,
          URL_ATHENA: urls.athena,
          INTERNAL_TOKEN: TOKEN,
          WORKER_INTERVAL_MS: '60000',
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
    await waitReady(urls[node], child);
  }

  return handles;
}

async function stopCluster(handles) {
  for (const { child } of handles) {
    try {
      child.kill();
    } catch (_) {
      // already gone
    }
  }
  await sleep(300);
}

async function seed() {
  for (const id of [2, 3, 5, 7, 9, 11]) {
    const owner = id % 2 === 0 ? 'artemis' : 'athena';
    const res = await call(owner, 'POST', '/api/trips', trip({ trip_id: id, total_amount: 10 }));
    check(res.status === 201, `seed ${id} on ${owner} (got ${res.status} ${JSON.stringify(res.body)})`);
  }

  await until(async () => {
    for (const id of [2, 3, 5, 7, 9, 11]) {
      const res = await call('hera', 'GET', `/api/trips/${id}`);
      if (res.status !== 200) return false;
    }
    return true;
  }, 'hera received the seed rows');
}

const cases = {
  async 'shard -> central: insert on artemis reaches hera, not athena'() {
    const res = await call('artemis', 'POST', '/api/trips', trip());
    check(res.status === 201, `insert accepted (got ${res.status} ${JSON.stringify(res.body)})`);

    const id = res.body.row.trip_id;
    check(id % 2 === 0, `artemis allocated an even id (got ${id})`);
    await until(async () => (await call('hera', 'GET', `/api/trips/${id}`)).status === 200, 'hera has the row');

    const athena = await call('athena', 'GET', `/api/trips/${id}`);
    check(athena.body.served_by !== 'athena', 'athena must not store an even id');
  },

  async 'central -> shard: update on hera reaches the owner shard'() {
    const id = 3;
    const written = await call('hera', 'PUT', `/api/trips/${id}`, { total_amount: 77.7 });
    check(written.status === 200, `hera accepted the update (got ${written.status})`);

    await until(async () => Number((await getRow('athena', id))?.total_amount) === 77.7, 'athena updated');
    check(Number((await getRow('hera', id)).total_amount) === 77.7, 'hera updated');
  },

  async 'write sent to the wrong shard is forwarded to the owner'() {
    const res = await call('artemis', 'PUT', '/api/trips/5', { total_amount: 11.1 });
    check(
      res.status === 200 && res.body.handled_by === 'athena',
      `forwarded to athena (got ${res.status} ${JSON.stringify(res.body)})`
    );
    await until(async () => Number((await getRow('hera', 5))?.total_amount) === 11.1, 'hera sees forwarded write');
  },

  async 'delete replicates as a tombstone'() {
    const created = await call('athena', 'POST', '/api/trips', trip());
    check(created.status === 201, `athena insert accepted (got ${created.status})`);

    const id = created.body.row.trip_id;
    await until(async () => Boolean(await getRow('hera', id)), 'hera has the row');

    const deleted = await call('hera', 'DELETE', `/api/trips/${id}`);
    check(deleted.status === 200, `hera accepted the delete (got ${deleted.status})`);

    await until(async () => (await call('athena', 'GET', `/api/trips/${id}`)).status === 404, 'athena deleted it');
  },

  async 'duplicate delivery is harmless'() {
    const note = {
      origin_node: 'artemis',
      note_id: Date.now() * 1000 + Math.floor(Math.random() * 1000),
      operation: 'update',
      trip_id: 2,
      payload: {
        ...trip({ trip_id: 2, total_amount: 5 }),
        last_modified: 0,
        last_origin: 'artemis',
        is_deleted: 0,
      },
    };

    const first = await call('hera', 'POST', '/internal/replicate', note);
    const second = await call('hera', 'POST', '/internal/replicate', note);

    check(
      ['applied', 'stale'].includes(first.body.status) && second.body.status === 'duplicate',
      `got ${first.body.status}/${second.body.status}`
    );
    check(Number((await getRow('hera', 2)).total_amount) !== 5, 'stale note did not overwrite newer data');
  },

  async 'central down: shard write queues, central recovers and catches up'() {
    await setState('hera', { block_inbound: true });

    const created = await call('artemis', 'POST', '/api/trips', trip({ total_amount: 21 }));
    check(created.status === 201, `artemis accepted the write (got ${created.status})`);
    const id = created.body.row.trip_id;

    await flushAll();
    const pending = (await call('artemis', 'GET', '/api/outbox')).body.rows;
    check(pending.some((note) => note.trip_id === id && note.status === 'PENDING'), 'note stays PENDING');

    check((await call('hera', 'GET', `/api/trips/${id}`)).status !== 500, 'hera still answers');

    await setState('hera', { block_inbound: false });
    await until(
      async () => !(await call('artemis', 'GET', '/api/outbox')).body.rows.some((note) => note.trip_id === id),
      'note delivered'
    );
    check(Boolean(await getRow('hera', id)), 'hera caught up');
  },

  async 'shard unavailable: write queues, read falls back, shard recovers'() {
    await setState('athena', { block_inbound: true });

    // A new odd row is written on hera; its note to athena stays PENDING.
    const created = await call('hera', 'POST', '/api/trips', trip({ trip_id: 5001, total_amount: 31.3 }));
    check(created.status === 201, `hera accepted the write (got ${created.status})`);
    const id = 5001;

    await flushAll();
    check(
      (await call('hera', 'GET', '/api/outbox')).body.rows.some((note) => note.trip_id === id),
      'note PENDING at hera'
    );

    // athena has not received the row yet, so the owner returns 404 and the
    // read falls back to hera.
    const failover = await call('artemis', 'GET', `/api/trips/${id}`);
    check(
      failover.status === 200 && failover.body.served_by === 'hera',
      `failover read served by hera (got ${failover.body.served_by})`
    );

    // A write for athena's row sent to artemis falls back to hera and is queued.
    const fallback = await call('artemis', 'PUT', '/api/trips/9', { total_amount: 41.4 });
    check(
      fallback.status === 200 && fallback.body.handled_by === 'hera',
      `fallback write handled by hera (got ${fallback.body.handled_by})`
    );

    await setState('athena', { block_inbound: false });
    await until(
      async () =>
        Number((await getRow('athena', id))?.total_amount) === 31.3 &&
        Number((await getRow('athena', 9))?.total_amount) === 41.4,
      'athena caught up'
    );
  },

  async 'ordering: update then delete queued while target down end deleted, in order'() {
    const created = await call('hera', 'POST', '/api/trips', trip({ total_amount: 1 }));
    check(created.status === 201, `hera insert accepted (got ${created.status})`);
    const id = created.body.row.trip_id;

    const shard = id % 2 ? 'athena' : 'artemis';
    await until(async () => Boolean(await getRow(shard, id)), 'shard has the row');

    await setState(shard, { block_inbound: true });
    await call('hera', 'PUT', `/api/trips/${id}`, { total_amount: 2 });
    await call('hera', 'DELETE', `/api/trips/${id}`);
    await setState(shard, { block_inbound: false });

    await until(async () => !(await getRow(shard, id)), 'row deleted on shard');
  },

  async 'concurrent writes to the same row converge everywhere'() {
    const id = 11; // athena's row; write at hera and athena "at the same time"
    await setState('hera', { block_outbound: true });
    await setState('athena', { block_outbound: true });

    const [fromHera, fromAthena] = await Promise.all([
      call('hera', 'PUT', `/api/trips/${id}`, { total_amount: 100 }),
      call('athena', 'PUT', `/api/trips/${id}`, { total_amount: 200 }),
    ]);
    check(
      fromHera.status === 200 && fromAthena.status === 200,
      `both writes accepted (got ${fromHera.status}/${fromAthena.status})`
    );

    await setState('hera', { block_outbound: false });
    await setState('athena', { block_outbound: false });

    await until(async () => {
      const [heraRow, athenaRow] = [await getRow('hera', id), await getRow('athena', id)];
      return (
        heraRow &&
        athenaRow &&
        Number(heraRow.total_amount) === Number(athenaRow.total_amount) &&
        Number(heraRow.last_modified) === Number(athenaRow.last_modified)
      );
    }, 'hera and athena agree');
  },

  async 'version-checked write: stale concurrent write gets 409, no lost update'() {
    const id = 7; // athena's row
    const base = Number((await getRow('athena', id))?.last_modified);

    const [fromHera, fromAthena] = await Promise.all([
      call('hera', 'PUT', `/api/trips/${id}`, {
        total_amount: 61,
        expected_last_modified: base,
      }),
      call('athena', 'PUT', `/api/trips/${id}`, {
        total_amount: 62,
        expected_last_modified: base,
      }),
    ]);

    const statuses = [fromHera.status, fromAthena.status].sort();
    check(
      statuses[0] === 200 && statuses[1] === 409,
      `one accepted and one conflicted (got ${fromHera.status}/${fromAthena.status})`
    );

    await until(async () => {
      const [heraRow, athenaRow] = [await getRow('hera', id), await getRow('athena', id)];
      return (
        heraRow &&
        athenaRow &&
        Number(heraRow.total_amount) === Number(athenaRow.total_amount) &&
        Number(heraRow.last_modified) === Number(athenaRow.last_modified)
      );
    }, 'holders agree after the version-checked race');

    const finalAmount = Number((await getRow('hera', id)).total_amount);
    check(
      finalAmount === 61 || finalAmount === 62,
      `final value is the accepted write (got ${finalAmount})`
    );
  },
};

async function runOnce(run) {
  URLS = urlsFor(run);
  const handles = await startCluster(URLS);
  const results = [];

  try {
    await seed();

    for (const [name, fn] of Object.entries(cases)) {
      await reset();
      const started = Date.now();
      try {
        await fn();
        results.push({ name, ok: true });
        console.log(`PASS run ${run}  ${name}  (${Date.now() - started} ms)`);
      } catch (err) {
        results.push({ name, ok: false, error: err.message });
        console.log(`FAIL run ${run}  ${name}\n     ${err.message}`);
      }
    }
  } finally {
    await reset();
    await stopCluster(handles);
  }

  return results;
}

(async () => {
  let passed = 0;
  let total = 0;

  for (let run = 1; run <= runs; run++) {
    try {
      const results = await runOnce(run);
      for (const result of results) {
        total++;
        if (result.ok) passed++;
      }
    } catch (err) {
      total++;
      console.log(`FAIL run ${run}  cluster startup\n     ${err.message}`);
    }
  }

  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
})();
