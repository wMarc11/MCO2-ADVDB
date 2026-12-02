## Project Files

| File | Description |
|---|---|
| `src/config.js` | Environment variables, node identity, peer URLs, ID allocation ranges, and the `ownsRow()` / `ownerOf()` fragmentation rules. |
| `src/db.js` | MySQL connection pool, query helper, and the transaction helper with a whitelisted isolation level. |
| `src/server.js` | Express server, health/list/verify routes, and startup of the outbox delivery worker. |
| `src/controllers/replication_controller.js` | Public trip write/read handlers, forwarding, internal listener routes, and operational endpoints. |
| `src/controllers/replication_helpers.js` | Atomic local write + outbox, receiver apply + receipt, ownership checks, and the retry worker. |
| `src/controllers/transport.js` | HTTP transport for notes and forwarded writes between nodes. |
| `src/routes/replication.js` | Backwards-compatible `/replicate/*` aliases for the same handlers. |
| `src/public/index.html` | Simple webpage that connects to the API and displays its data. |
| `scripts/load-data.js` | Reads the SQL dataset and loads only the records assigned to the current node. |
| `sql/common.sql` | `trips`, `outbox`, `replication_log`, and `node_state` schemas. |
| `.env.example` | Template for the environment variables. Copy this file as `.env` and fill in your own database credentials. |

## Data Fragmentation

The dataset is divided among the three nodes based on `trip_id`.

| Node | Assigned Records |
|---|---|
| `hera` (server0) | All records (full copy) |
| `artemis` (server1) | Even `trip_id` values |
| `athena` (server2) | Odd `trip_id` values |

The rule is defined once in `src/config.js` through `ownsRow()` and `ownerOf()`. The data loader uses the same rule to decide which seed rows to insert.

## Replication

Each node has three tables:

| Table | Purpose |
|---|---|
| `trips` | The actual data. Deletes are soft tombstones (`is_deleted = 1`). |
| `outbox` | Pending notes saying "tell another node about this write". |
| `replication_log` | Receipts saying "this note has already been applied". |

A write is accepted only by a node that owns the row:

- `hera` accepts every `trip_id`.
- `artemis` accepts even `trip_id`s.
- `athena` accepts odd `trip_id`s.

If a write arrives at the wrong shard, it is forwarded to the owner. If the owner is unreachable, `hera` can accept it and queue the shard delivery.

### Write path

1. The receiving node checks ownership.
2. In one transaction, it changes `trips` and inserts a `PENDING` note into `outbox`.
3. The note target is `hera` for shard-originated writes, or the owning shard for hera-originated writes.
4. The API replies after the accepting node commits its local row and note; it does not wait for replication to the other node.
5. A worker on every node scans `outbox` at startup and every `WORKER_INTERVAL_MS`.
6. The receiver checks ownership, checks `replication_log`, then applies the row and records the receipt in one transaction. It never creates another outbox note.
7. The sender marks the note `APPLIED` only after the receiver acknowledges. Failures stay `PENDING` and retry with backoff.

The receiver uses `last_modified` plus `last_origin` as a deterministic last-writer-wins guard, so a delayed or duplicated note cannot overwrite a newer value.

### Endpoints

| Operation | Endpoint | Behavior |
|---|---|---|
| Insert | `POST /api/trips` | Insert locally (or forward to the owner) and queue a note. |
| Update | `PUT /api/trips/:id` | Update locally (or forward to the owner) and queue a note. |
| Delete | `DELETE /api/trips/:id` | Soft-delete locally (or forward to the owner) and queue a note. |
| Read | `GET /api/trips/:id` | Read the local copy; if this node does not own the row, ask the owning shard and fall back to hera if it is unavailable or has not received the row yet. |
| Outbox | `GET /api/outbox?status=PENDING\|APPLIED\|ALL` | Inspect this node's notes. |
| Flush | `POST /api/replication/flush` | Run the delivery worker once immediately. |
| Node state | `GET/POST /api/node-state` | Read or set `block_inbound` / `block_outbound` for failure tests. |

The original `/replicate/*` and `/replicate/records/*` paths are kept as aliases. Internal routes (`/internal/replicate` and `/internal/write`) require the shared `INTERNAL_TOKEN` in `x-internal-token`.

## Failure Testing

- `block_inbound = true` makes the node reject internal notes and forwarded writes with `503`.
- `block_outbound = true` stops the delivery worker from sending notes.
- Pending notes remain in `outbox`; clearing the block lets the next worker scan deliver them.
- Because the receiver records a receipt in the same transaction as the data change, retries are harmless.
- Because the sender updates `trips` and inserts the outbox note in one transaction, there is no "data changed but note missing" state.

## Running Locally

First, install the required packages and create your own `.env` file:

```powershell
npm install
Copy-Item .env.example .env
```

Edit `.env` with your database credentials, node ID, peer URLs, and the same `INTERNAL_TOKEN` on all three nodes. Run `sql/common.sql` once per node; it creates the replication tables and also adds the replication columns to an existing older `trips` table. Then start the server:

```powershell
node src/server.js
```

Once the server is running, open <http://127.0.0.1:3000/>.

The `/api/health` endpoint can be accessed even without a MySQL connection. However, `/api/trips` and `/api/verify` require a working MySQL connection using the configured `DB_HOST` and `DB_PORT`.

**Note:** If you're running the application on your own laptop, `127.0.0.1:3306` refers to your laptop's MySQL server, not the MySQL server on our VM. Getting a database connection error is expected unless you've configured the connection to the VM.

## Automated Testing

Two test suites run without a MySQL server:

```powershell
npm test                 # both suites
npm run test:logic       # core algorithm, 23 assertions
npm run test:cluster     # three real HTTP nodes with in-memory databases
```

`test:cluster` starts `hera`, `artemis`, and `athena` on ports 3100-3102, gives each process its own in-memory store through `scripts/memory-db-hook.js`, seeds rows, and exercises:

- shard-to-central and central-to-shard replication
- forwarding a write sent to the wrong shard
- tombstone deletes
- duplicate note delivery
- queuing and recovery when the central node or a shard is unavailable
- read fallback to `hera`
- update/delete ordering
- concurrent writes converging through last-writer-wins

It uses the real Express routes, outbox worker, HTTP transport, transactions, and ownership checks; only the MySQL driver is replaced. It does **not** validate the SQL DDL or MySQL-specific behavior, so still run the loader against a real MySQL instance before deployment.

Use `npm run test:cluster -- --runs=3` to repeat the suite, or set `TEST_BASE_PORT` to avoid port conflicts.

## Checking the Data Distribution

You can check how many records will be assigned to each node without actually inserting anything into MySQL by using `--dry-run`:

```powershell
node scripts/load-data.js --node=hera --dry-run
node scripts/load-data.js --node=artemis --dry-run
node scripts/load-data.js --node=athena --dry-run
```

The expected results are 500 rows for Hera and 250 rows each for Artemis and Athena.

By default, the loader reads the dataset from:

```text
Dataset/V2 (500 rows)/trips_table.sql
```

If the dataset is stored somewhere else, specify its location using `--file=...`. Use `--reset` to clear `trips`, `outbox`, `replication_log`, and `node_state` before loading, all in one transaction.

Do not import `Dataset/*/trips_table.sql` directly: those files are raw dumps with `DROP TABLE` and the old schema. Use `scripts/load-data.js` so only the current node's fragment is loaded and the replication columns are preserved.
