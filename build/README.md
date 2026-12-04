## Project Files

| File | Description |
|---|---|
| `src/config.js` | Environment variables, node identity, peer URLs, ID allocation ranges, and the `ownsRow()` / `ownerOf()` fragmentation rules. |
| `src/db.js` | MySQL connection pool, query helper, and the transaction helper with a whitelisted isolation level. |
| `src/server.js` | Express server, health/verify routes, router mounts, and startup of the outbox delivery worker. |
| `src/controllers/replication_controller.js` | Public trip write/read handlers, forwarding, internal listener routes, and operational endpoints. |
| `src/controllers/replication_helpers.js` | Atomic local write + outbox, receiver apply + receipt, ownership checks, and the retry worker. |
| `src/controllers/transport.js` | HTTP transport for notes, forwarded writes, and cross-node reads. |
| `src/controllers/catalog_controller.js` | Cluster-wide record listing/search, local stats, cluster summary, flags, outbox, and flush proxies. |
| `src/controllers/reports_controller.js` | Five text-based reports and JSON tables. |
| `src/controllers/demo_controller.js` | Concurrency-lab routes, run lock, timeout, flag cleanup, and contract validation. |
| `src/demo/contract.js` | Frozen result/catalog schema shared by the lab UI and scenario implementations. |
| `src/demo/helpers.js` | Scenario utilities: HTTP calls, snapshots, convergence waits, gates, and consistency checks. |
| `src/demo/cases.js` | Concurrency scenario catalog and implementations (team-owned). |
| `src/routes/replication.js` | Backwards-compatible `/replicate/*` aliases for the same handlers. |
| `src/public/index.html` | Four-tab web UI: Records, Reports, Cluster, and Concurrency Lab. |
| `src/public/app.js` | Plain browser JavaScript; talks only to its own origin. |
| `src/public/styles.css` | Styling for the web UI. |
| `scripts/load-data.js` | Reads the SQL dataset and loads only the records assigned to the current node. |
| `scripts/test-demo.js` | End-to-end concurrency-lab test against three in-memory HTTP nodes. |
| `scripts/validate-demo-result.js` | Validates a saved lab result against the frozen contract. |
| `sql/common.sql` | `trips`, `outbox`, `replication_log`, and `node_state` schemas. |
| `.env.example` | Template for the environment variables. Copy this file as `.env` and fill in your own database credentials. |
| `LOCAL_SETUP.md` | Step-by-step setup for running all three nodes on one computer. |
| `sql/local-databases.sql` | Local-only helper that creates the two shard databases on one MySQL server. |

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

### Lost-update prevention (optimistic concurrency control)

Blind writes keep the availability-first behavior above. In addition, a client can
make a write version-checked by sending the `last_modified` value it read:

```json
PUT /api/trips/9202
{ "total_amount": 120, "expected_last_modified": 1764835200000 }
```

- Version-checked writes are routed to the row's **single write authority** (the
  parity shard), not accepted by whichever node received the request.
- The authority locks the row with `SELECT ... FOR UPDATE`, then compares
  `expected_last_modified` with the locked row.
- If they differ, it returns `409 Conflict` with the current version and does
  **not** change the row. If they match, the write commits and advances the
  version. Two concurrent writers that read the same version therefore produce
  one success and one `409`, instead of both reporting success and one being
  silently discarded.
- Version-checked writes have no local fallback: if the authority is
  unreachable, the client gets an error and can retry. Accepting the write
  locally would bypass the single-authority version check.
- Deletes accept the version as a query parameter:
  `DELETE /api/trips/9202?expected_last_modified=1764835200000`.

Blind writes still converge through LWW; the version check is what prevents a
classic lost update for read-modify-write clients. The Records UI sends the
version it loaded and reloads on `409`.

### Endpoints

| Operation | Endpoint | Behavior |
|---|---|---|
| Insert | `POST /api/trips` | Insert locally (or forward to the owner) and queue a note. |
| Update | `PUT /api/trips/:id` | Update locally (or forward to the owner) and queue a note. With `expected_last_modified`, a stale write is rejected with `409`. |
| Delete | `DELETE /api/trips/:id` | Soft-delete locally (or forward to the owner) and queue a note. With `?expected_last_modified=`, a stale delete is rejected with `409`. |
| Read | `GET /api/trips/:id` | Read the local copy; if this node does not own the row, ask the owner and fall back to hera if necessary. A local tombstone always returns `404`. |
| Outbox | `GET /api/outbox?status=PENDING\|APPLIED\|ALL` | Inspect this node's notes. |
| Flush | `POST /api/replication/flush` | Run the delivery worker once immediately. |
| Node state | `GET/POST /api/node-state` | Read or set `block_inbound` / `block_outbound` for failure tests. |

The original `/replicate/*` and `/replicate/records/*` paths are kept as aliases. Internal routes (`/internal/replicate` and `/internal/write`) require the shared `INTERNAL_TOKEN` in `x-internal-token`.

### Web application endpoints

These are used by the five-tab UI. The browser only calls its own node; the server does any cross-node fan-out.

| Area | Endpoint | Behavior |
|---|---|---|
| Records | `GET /api/trips?q=&vendor=&min_amount=&max_amount=&from=&to=&include_deleted=&limit=&offset=` | Cluster-wide search. `hera` answers locally; a shard forwards to `hera` and falls back to the disjoint union of the two shards. |
| Diagnostics | `GET /api/local/trips` | This node's own rows, with the same filters. |
| Diagnostics | `GET /api/local/stats` | This node's live/deleted/even/odd counts and live total. |
| Diagnostics | `GET /api/verify` | This node's live row count and total amount. |
| Reports | `GET /api/reports` | Report catalog (id, title, description, columns). |
| Reports | `GET /api/reports/:id` | JSON table for the selected report. |
| Cluster | `GET /api/cluster/summary` | Per-node stats plus fragment/consistency checks and a verdict. |
| Cluster | `GET/POST /api/cluster/flags` | Read or set block flags on any node through the current node. |
| Cluster | `GET /api/cluster/outbox?status=&limit=` | Outbox rows and pending counts from all three nodes. |
| Cluster | `POST /api/cluster/flush` | Force one delivery pass on all three nodes. |
| Lab | `GET /api/demo/cases` | Scenario catalog; the UI is driven entirely by this response. |
| Lab | `POST /api/demo/run` | Run `{case, variant, id}`; results follow `src/demo/contract.js`. |
| Lab | `GET /api/demo/last`, `GET /api/demo/history` | Most recent run and recent run summaries. |
| Lab | `GET /api/demo/local-row/:id` | Local row including tombstones, used by scenario snapshots. |
| Recovery | `GET /api/recovery/cases` | Recovery case catalog. |
| Recovery | `POST /api/recovery/run` | Run `{case, variant, id}` for cases 1-4. |
| Recovery | `GET /api/recovery/last`, `GET /api/recovery/history` | Most recent recovery run and history. |

The five reports are `vendor-summary`, `daily-activity`, `distance-bands`, `deleted-records`, and `consistency-audit`. Reports are computed on `hera` because it holds the complete replica; a shard forwards the request.

## Failure Testing

- `block_inbound = true` makes the node reject internal notes and forwarded writes with `503`.
- `block_outbound = true` stops the delivery worker from sending notes.
- Pending notes remain in `outbox`; clearing the block lets the next worker scan deliver them.
- Because the receiver records a receipt in the same transaction as the data change, retries are harmless.
- Because the sender updates `trips` and inserts the outbox note in one transaction, there is no "data changed but note missing" state.

## Concurrency Lab

The fourth tab runs the three required concurrency cases through the real HTTP API:

| Case | Variants | What it shows |
|---|---|---|
| 1 | `default` | Concurrent reads of the same item return the same value. |
| 2 | `write-update`, `write-delete`, `reverse-update` | One writer and concurrent readers; the writer reads its own write while readers can observe replication lag. |
| 3 | `update-update`, `update-delete`, `delete-delete` | Two writers read the same version and submit version-checked writes; the authority accepts one and rejects the other with `409`, then both replicas converge on the accepted version. |

The lab only uses trip IDs `9200`–`9299`, so seed rows and other test rows are never touched. Case 2 and case 3 use `block_outbound` to hold replication while the experiment runs, then unblock and wait for convergence. Case 3 sends the same `expected_last_modified` from both writers and asserts exactly one `200` and one `409`. The scenario records before/during/after snapshots, transaction timings, outbox evidence, checks, and a final `CONSISTENT` / `INCONSISTENT` / `UNKNOWN` verdict.

`src/demo/cases.js` is the only file the concurrency owner needs to edit. The UI reads `GET /api/demo/cases`, and every result is validated against `src/demo/contract.js` before it is returned. A saved result can be checked with:

```powershell
node scripts/validate-demo-result.js path/to/result.json
```

## Recovery Lab

The fifth tab simulates the 4 required global failure/recovery cases through the real HTTP API and failure flags:

| Case | Scenario | What it shows |
|---|---|---|
| 1 | Shard → Central replication fails | A shard write commits locally, but `hera.block_inbound` causes replication to central to fail; note stays `PENDING`. |
| 2 | Central recovers missed writes | After unblock, central drains missed notes and converges to the latest shard writes. |
| 3 | Central → Shard replication fails | A central write commits locally, but target shard `block_inbound` causes replication to fail; note stays `PENDING`. |
| 4 | Shard recovers missed writes | After unblock, the shard drains missed central notes and converges. |

Each run captures before/during/after snapshots, transaction evidence, outbox state, checks, and a `CONSISTENT` / `INCONSISTENT` / `UNKNOWN` verdict. Scenarios live in `src/demo/recovery_cases.js`; the endpoint is `POST /api/recovery/run`.

The Recovery Lab also has a manual inbound failure control. Select a node and block inbound replication, make a transaction through a different node in the Records tab, then restore inbound and replay. The lab flushes the cluster queues and displays the chosen trip as stored locally on the recovered node. While Hera's inbound replication is blocked, Records reads use the shard union so writes already held by a shard remain visible across the app. This simulates a replication partition at the app level; the target app remains reachable for status and control requests.

```powershell
npm run test:recovery
```

## Running Locally

To run all three nodes on one computer (one MySQL server with three databases, and
the app on ports `3000`, `3001`, and `3002`), follow
[LOCAL_SETUP.md](LOCAL_SETUP.md). The steps below are the single-node version.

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

Four test suites run without a MySQL server:

```powershell
npm test                 # all four suites
npm run test:logic       # core algorithm, 28 assertions
npm run test:cluster     # three real HTTP nodes with in-memory databases
npm run test:demo        # all seven concurrency-lab variants on three nodes
npm run test:recovery    # four global failure/recovery scenarios on three nodes
```

`test:cluster` starts `hera`, `artemis`, and `athena` on ports 3100-3102, gives each process its own in-memory store through `scripts/memory-db-hook.js`, seeds rows, and exercises:

- shard-to-central and central-to-shard replication
- forwarding a write sent to the wrong shard
- tombstone deletes
- duplicate note delivery
- queuing and recovery when the central node or a shard is unavailable
- read fallback to `hera`
- update/delete ordering
- blind concurrent writes converging through last-writer-wins
- version-checked concurrent writes producing one `200` and one `409`

It uses the real Express routes, outbox worker, HTTP transport, transactions, and ownership checks; only the MySQL driver is replaced. It does **not** validate the SQL DDL or MySQL-specific behavior, so still run the loader against a real MySQL instance before deployment.

Use `npm run test:cluster -- --runs=3` to repeat the suite, or set `TEST_BASE_PORT` to avoid port conflicts.

`test:demo` starts another three-node cluster on ports 3400-3402 and runs every concurrency-lab variant through `POST /api/demo/run`. It asserts the result against the frozen contract, verifies that all scenario checks pass, and checks that update-vs-update keeps one absolute value instead of composing the two deltas. Set `TEST_DEMO_PORT` to avoid port conflicts.

`test:recovery` starts a three-node cluster on ports 3500-3502 and runs the four global failure/recovery scenarios through `POST /api/recovery/run`, checking before/during/after snapshots, pending outbox evidence, recovery convergence, and final consistency. Set `TEST_RECOVERY_PORT` to avoid port conflicts.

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
