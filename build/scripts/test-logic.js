// A database-free check of the replication algorithm. It replaces the MySQL
// pool with an in-memory fake so the core logic can be tested without a server.
//
// Run with: npm run test:logic
process.env.NODE_ID = 'hera';
process.env.INTERNAL_TOKEN = process.env.INTERNAL_TOKEN || 'test-token';

const cfg = require('../src/config');
const db = require('../src/db');
const repl = require('../src/controllers/replication_helpers');

const trips = new Map();
const outbox = [];
const receipts = new Set();
const state = new Map();
let noteSeq = 1;

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

const conn = {
  async query(sql, params = []) {
    sql = normalize(sql);

    if (sql === 'SELECT * FROM trips WHERE trip_id = ? FOR UPDATE') {
      return [[trips.get(Number(params[0]))].filter(Boolean)];
    }
    if (sql === 'SELECT trip_id FROM trips WHERE trip_id = ?') {
      const id = Number(params[0]);
      return [trips.has(id) ? [{ trip_id: id }] : []];
    }
    if (sql === "SELECT value FROM node_state WHERE name = 'next_id' FOR UPDATE") {
      return [[{ value: state.get('next_id') }]];
    }
    if (sql === 'SELECT value FROM node_state WHERE name = ?') {
      const key = params[0];
      return [state.has(key) ? [{ value: state.get(key) }] : []];
    }
    if (sql.startsWith('INSERT IGNORE INTO node_state')) {
      const [key, value] = params;
      if (!state.has(key)) state.set(key, value);
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO node_state')) {
      state.set(params[0], params[1]);
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith("UPDATE node_state SET value = ? WHERE name = 'next_id'")) {
      state.set('next_id', params[0]);
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO trips')) {
      const [id, vendor, pickup, dropoff, distance, amount, modified, origin, deleted] = params;
      trips.set(Number(id), {
        trip_id: Number(id),
        vendor_name: vendor,
        tpep_pickup_datetime: pickup,
        tpep_dropoff_datetime: dropoff,
        trip_distance: distance,
        total_amount: amount,
        last_modified: modified,
        last_origin: origin,
        is_deleted: deleted,
      });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO outbox')) {
      const [origin, operation, tripId, payload, target] = params;
      const note = {
        note_id: noteSeq++,
        origin_node: origin,
        operation,
        trip_id: tripId,
        payload,
        target_node: target,
      };
      outbox.push(note);
      return [{ insertId: note.note_id, affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO replication_log')) {
      const key = `${params[0]}:${params[1]}`;
      if (receipts.has(key)) {
        const err = new Error('duplicate');
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      receipts.add(key);
      return [{ affectedRows: 1 }];
    }

    throw new Error(`Unhandled SQL in mock: ${sql}`);
  },
};

db.withTransaction = async (fn) => fn(conn);
db.query = async (sql, params) => {
  const [rows] = await conn.query(sql, params);
  return rows;
};

let checks = 0;

function assert(condition, message) {
  checks++;
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function expectHttpError(promise, status, message) {
  try {
    await promise;
  } catch (err) {
    assert(err.status === status, `${message} (expected ${status}, got ${err.status}: ${err.message})`);
    return;
  }
  throw new Error(`ASSERTION FAILED: ${message} (no error thrown)`);
}

const fields = {
  vendor_name: 'Mock Vendor',
  tpep_pickup_datetime: '2026-01-02 03:04:05',
  tpep_dropoff_datetime: '2026-01-02 03:24:05',
  trip_distance: 2.5,
  total_amount: 12.75,
};

(async () => {
  // Ownership rules.
  assert(cfg.ownsRow('hera', 1) && cfg.ownsRow('hera', 2), 'hera owns every row');
  assert(cfg.ownsRow('artemis', 2) && !cfg.ownsRow('artemis', 3), 'artemis owns even rows');
  assert(cfg.ownsRow('athena', 3) && !cfg.ownsRow('athena', 2), 'athena owns odd rows');
  assert(cfg.ownerOf(2) === 'artemis' && cfg.ownerOf(3) === 'athena', 'ownerOf picks a shard');

  // Insert on hera: local row + note, targeting the owning shard.
  const write = await repl.writeLocal('insert', null, fields);
  assert(write.row.trip_id === 10000000, 'hera allocates its first id');
  assert(write.target === 'artemis', 'hera targets the owning shard');
  assert(outbox.length === 1, 'one outbox note is created atomically');
  assert(trips.has(10000000), 'the trips row exists locally');

  // Receiver does not have the row yet: insert must be an upsert, not an update.
  const payload = JSON.parse(outbox[0].payload);
  trips.delete(10000000);
  const status = await repl.applyEvent({
    origin_node: 'hera',
    note_id: outbox[0].note_id,
    operation: 'insert',
    trip_id: 10000000,
    payload,
  });
  assert(status === 'applied', 'a missing row is inserted by the receiver');
  assert(trips.get(10000000).vendor_name === 'Mock Vendor', 'replicated data matches');

  // Duplicate note ids are harmless, even with a mutated payload.
  const duplicate = await repl.applyEvent({
    origin_node: 'hera',
    note_id: outbox[0].note_id,
    operation: 'insert',
    trip_id: 10000000,
    payload: { broken: true },
  });
  assert(duplicate === 'duplicate', 'duplicate wins before payload validation');

  // Update merges omitted fields into the full-row outbox payload.
  const updated = await repl.writeLocal('update', 10000000, { total_amount: 20 });
  assert(updated.row.total_amount === 20, 'update applies the supplied field');
  assert(updated.row.vendor_name === 'Mock Vendor', 'update preserves omitted fields');
  await expectHttpError(repl.writeLocal('update', 10000000, {}), 400, 'empty update is rejected');

  // Optimistic concurrency control: a stale expected version is rejected and
  // does not change the row, while the matching version is accepted.
  const baseVersion = Number(trips.get(10000000).last_modified);
  const occUpdate = await repl.writeLocal(
    'update',
    10000000,
    { total_amount: 30 },
    { expectedLastModified: baseVersion }
  );
  assert(occUpdate.row.total_amount === 30, 'matching expected version is accepted');
  assert(occUpdate.row.last_modified > baseVersion, 'accepted write advances the version');
  await expectHttpError(
    repl.writeLocal('update', 10000000, { total_amount: 40 }, { expectedLastModified: baseVersion }),
    409,
    'stale expected version is rejected'
  );
  assert(Number(trips.get(10000000).total_amount) === 30, 'rejected write did not change the row');
  await expectHttpError(
    repl.writeLocal('delete', 10000000, {}, { expectedLastModified: baseVersion }),
    409,
    'stale versioned delete is rejected'
  );

  // Delete writes a full tombstone and queues a note.
  const beforeDelete = { ...trips.get(10000000) };
  const deleted = await repl.writeLocal('delete', 10000000, {});
  assert(deleted.row.is_deleted === 1, 'delete writes a tombstone');
  assert(deleted.row.vendor_name === 'Mock Vendor', 'delete keeps the row fields');
  const deleteNote = outbox[outbox.length - 1];
  assert(deleteNote.operation === 'delete', 'delete queues one note');

  // Replaying that delete on a receiver stores the tombstone.
  trips.set(10000000, beforeDelete);
  const deleteStatus = await repl.applyEvent({
    origin_node: 'hera',
    note_id: deleteNote.note_id,
    operation: 'delete',
    trip_id: 10000000,
    payload: JSON.parse(deleteNote.payload),
  });
  assert(deleteStatus === 'applied', 'receiver applies a delete tombstone');
  assert(trips.get(10000000).is_deleted === 1, 'receiver stores the tombstone');

  // Validation.
  await expectHttpError(repl.writeLocal('insert', -1, fields), 400, 'negative id is rejected');
  await expectHttpError(repl.writeLocal('insert', null, { ...fields, trip_distance: '   ' }), 400, 'blank number is rejected');
  await expectHttpError(repl.writeLocal('insert', null, { ...fields, tpep_pickup_datetime: '2026-01-01 24:00:00' }), 400, 'impossible time is rejected');
  await expectHttpError(repl.writeLocal('insert', null, { ...fields, vendor_name: '' }), 400, 'empty vendor is rejected');

  console.log(`logic checks passed (${checks} assertions, no database required)`);
})().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
