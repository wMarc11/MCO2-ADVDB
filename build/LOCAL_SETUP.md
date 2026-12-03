# Local Setup: Three Nodes on One Computer

This guide runs the complete three-node cluster on one machine:

| Node | Role | Fragment | Port | Local database |
|---|---|---|---|---|
| `hera` | central / coordinator | all 500 rows | `3000` | `stadvdb_mco2` |
| `artemis` | shard | even `trip_id` (250 rows) | `3001` | `stadvdb_artemis` |
| `athena` | shard | odd `trip_id` (250 rows) | `3002` | `stadvdb_athena` |

One MySQL server hosts three separate databases. The application processes are still
separate Node processes and still replicate through HTTP, so the cluster behavior is
the same as the VM deployment. Only the database connection target changes.

> **Important:** each app process must use the database that matches its node.
> `hera` uses `stadvdb_mco2`, `artemis` uses `stadvdb_artemis`, and `athena` uses
> `stadvdb_athena`. The loader has the same requirement.

All commands below are for Windows PowerShell. Run them from the `build/` folder
unless noted otherwise.

---

## 1. Prerequisites

- Node.js 18 or newer (`node --version`)
- npm
- MySQL 8.x running on `127.0.0.1:3306`
- The MySQL client (`mysql`) on your `PATH`
- The dataset at `../Dataset/V2 (500 rows)/trips_table.sql` relative to `build/`

If `mysql` is not on `PATH`, add MySQL's `bin` folder, for example:

```powershell
$env:Path += ";C:\Program Files\MySQL\MySQL Server 8.0\bin"
```

---

## 2. Install Node dependencies

```powershell
cd build
npm install
```

---

## 3. Create the local databases

Log in to MySQL as an administrator (usually `root`).

Run the common schema first. It creates `stadvdb_mco2` and its four tables:

```powershell
Get-Content .\sql\common.sql -Raw | mysql -u root -p
```

Then create the two shard databases by cloning those table structures:

```powershell
Get-Content .\sql\local-databases.sql -Raw | mysql -u root -p
```

If you prefer `cmd.exe`:

```cmd
mysql -u root -p < sql\common.sql
mysql -u root -p < sql\local-databases.sql
```

`local-databases.sql` is only for this one-computer setup. The real VMs each use
their own MySQL server and the database name `stadvdb_mco2`.

### Create the app database user

Create a dedicated user instead of putting `root` in `.env`. Replace the password
with your own local password:

```sql
CREATE USER IF NOT EXISTS 'mco2'@'localhost' IDENTIFIED BY 'your-local-password';
GRANT ALL PRIVILEGES ON `stadvdb_mco2`.* TO 'mco2'@'localhost';
GRANT ALL PRIVILEGES ON `stadvdb_artemis`.* TO 'mco2'@'localhost';
GRANT ALL PRIVILEGES ON `stadvdb_athena`.* TO 'mco2'@'localhost';
FLUSH PRIVILEGES;
```

If MySQL rejects `mco2@localhost` when the app connects to `127.0.0.1`, create the
same user for `127.0.0.1`:

```sql
CREATE USER IF NOT EXISTS 'mco2'@'127.0.0.1' IDENTIFIED BY 'your-local-password';
GRANT ALL PRIVILEGES ON `stadvdb_mco2`.* TO 'mco2'@'127.0.0.1';
GRANT ALL PRIVILEGES ON `stadvdb_artemis`.* TO 'mco2'@'127.0.0.1';
GRANT ALL PRIVILEGES ON `stadvdb_athena`.* TO 'mco2'@'127.0.0.1';
FLUSH PRIVILEGES;
```

Check the result:

```sql
SHOW DATABASES LIKE 'stadvdb%';
```

You should see `stadvdb_mco2`, `stadvdb_artemis`, and `stadvdb_athena`.

---

## 4. Create the shared `.env`

```powershell
Copy-Item .env.example .env
```

Edit `build/.env` so it looks like this. Replace the password and token with your
own values:

```dotenv
NODE_ID=hera
PORT=3000
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=mco2
DB_PASSWORD=your-local-password
DB_NAME=stadvdb_mco2

INTERNAL_TOKEN=local-dev-token-change-me

URL_HERA=http://127.0.0.1:3000
URL_ARTEMIS=http://127.0.0.1:3001
URL_ATHENA=http://127.0.0.1:3002

WORKER_INTERVAL_MS=3000
REQUEST_TIMEOUT_MS=3000
```

- `INTERNAL_TOKEN` must be identical on all three nodes. Since all three local
  processes share this `.env`, that is automatic.
- Do **not** change the three `URL_*` values for the local setup.
- Only `NODE_ID`, `PORT`, and `DB_NAME` differ per node. Override those in each
  terminal as shown below.
- `.env` is gitignored. Never commit it.

Environment variables set in a terminal override `.env`, so the overrides below
take effect without editing the file three times.

---

## 5. Load each node's fragment

If the tables are empty, load them. The `--reset` flag clears `trips`, `outbox`,
`replication_log`, and `node_state` first, so use it only when you want a clean
fragment.

```powershell
# hera: all 500 rows
$env:NODE_ID="hera"; $env:PORT="3000"; $env:DB_NAME="stadvdb_mco2"
node scripts/load-data.js --node=hera --reset

# artemis: the 250 even trip_ids
$env:NODE_ID="artemis"; $env:PORT="3001"; $env:DB_NAME="stadvdb_artemis"
node scripts/load-data.js --node=artemis --reset

# athena: the 250 odd trip_ids
$env:NODE_ID="athena"; $env:PORT="3002"; $env:DB_NAME="stadvdb_athena"
node scripts/load-data.js --node=athena --reset
```

Expected output:

```text
[hera] loaded 500 rows | table now has 500, total=...
[artemis] loaded 250 rows | table now has 250, total=...
[athena] loaded 250 rows | table now has 250, total=...
```

`--node` and `DB_NAME` must match. If you load `artemis` into `stadvdb_mco2`, for
example, the row counts will be wrong and the cluster checks will fail.

To preview a fragment without writing anything:

```powershell
node scripts/load-data.js --node=hera --dry-run
```

---

## 6. Start the three nodes

Use three separate terminals, all in the `build/` folder.

**Terminal 1 — hera**

```powershell
$env:NODE_ID="hera"; $env:PORT="3000"; $env:DB_NAME="stadvdb_mco2"
npm start
```

**Terminal 2 — artemis**

```powershell
$env:NODE_ID="artemis"; $env:PORT="3001"; $env:DB_NAME="stadvdb_artemis"
npm start
```

**Terminal 3 — athena**

```powershell
$env:NODE_ID="athena"; $env:PORT="3002"; $env:DB_NAME="stadvdb_athena"
npm start
```

Each terminal should print a line like:

```text
[hera] role=central fragment=all trip_ids (coordinator) listening on :3000
```

Open the web app at <http://127.0.0.1:3000/>. You can also open `3001` and `3002`;
every node serves the same UI.

Keep all three terminals running while you use the app.

---

## 7. Verify the cluster

### Health

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
Invoke-RestMethod http://127.0.0.1:3001/api/health
Invoke-RestMethod http://127.0.0.1:3002/api/health
```

Each response should show the right `node`, `role`, and `fragment`.

### Smoke test

```powershell
npm run smoke -- http://127.0.0.1:3000 http://127.0.0.1:3001 http://127.0.0.1:3002
```

Expected: `14/14` checks passing on each node. This is read-only and does not create
demo rows.

### Cluster consistency

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/cluster/summary | ConvertTo-Json -Depth 6
```

Expected after a fresh load:

- `hera` live rows: `500`
- `artemis` live rows: `250`
- `athena` live rows: `250`
- overall verdict: `CONSISTENT`

You can also check one node's local count and total:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/verify
```

---

## 8. Run the automated tests

These tests do **not** need MySQL. They start temporary three-node clusters with an
in-memory database hook:

```powershell
npm test                 # all three suites
npm run test:logic       # core algorithm, 23 assertions
npm run test:cluster     # replication, forwarding, failure/recovery
npm run test:demo        # all concurrency-lab variants
```

`test:cluster` uses ports `3100`-`3102` and `test:demo` uses `3400`-`3402`. If those
are busy, set `TEST_BASE_PORT` or `TEST_DEMO_PORT`.

---

## 9. Use the Concurrency Lab

Open the **Concurrency Lab** tab in the web UI and run cases 1-3. The lab only uses
trip IDs `9200`-`9299`, so seed rows and the fixed test rows are not modified.

To run a scenario from PowerShell:

```powershell
$body = '{"case":1,"variant":"default","id":9200}'
Invoke-RestMethod -Method Post `
  -Uri http://127.0.0.1:3000/api/demo/run `
  -ContentType 'application/json' `
  -Body $body
```

Case 2 and case 3 intentionally block outbound replication during the experiment,
then unblock and wait for convergence. The result includes before/during/after
snapshots, timings, outbox evidence, checks, and a `CONSISTENT` / `INCONSISTENT` /
`UNKNOWN` verdict.

---

## 10. Stop and reset

Stop each node with `Ctrl+C` in its terminal.

Reset and reload one node:

```powershell
$env:NODE_ID="hera"; $env:PORT="3000"; $env:DB_NAME="stadvdb_mco2"
node scripts/load-data.js --node=hera --reset
```

Do the same for `artemis` and `athena` with their own `DB_NAME` values. Stop all
three nodes before resetting if you want to avoid a worker observing an empty table
mid-reset.

For a completely fresh start, drop and recreate the databases:

```sql
DROP DATABASE stadvdb_mco2;
DROP DATABASE stadvdb_artemis;
DROP DATABASE stadvdb_athena;
```

Then repeat steps 3, 5, and 6.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `ER_ACCESS_DENIED_ERROR` | Wrong password, or the user grant does not match `127.0.0.1` | Recheck `DB_PASSWORD`; create `mco2@127.0.0.1` as shown in step 3. |
| `ER_BAD_DB_ERROR: Unknown database` | Shard databases were not created | Run `sql/local-databases.sql` after `sql/common.sql`. |
| `ECONNREFUSED 127.0.0.1:3306` | MySQL is not running | Start the MySQL service, or fix `DB_HOST` / `DB_PORT`. |
| `EADDRINUSE` | Another process already uses the port | Stop the other node, or check with `Get-NetTCPConnection -LocalPort 3000`. |
| App starts but shows the wrong fragment | `NODE_ID` and `DB_NAME` do not match | Use the exact pairs from step 6; restart the node. |
| Counts are wrong after loading | Loader used the wrong `--node` or `DB_NAME` | Reload with `--reset` using the matching pair. |
| Writes to another node return `503` | A peer is down, or `INTERNAL_TOKEN` differs | Start all three nodes; keep one shared token in `.env`. |
| Data does not replicate immediately | Worker runs every few seconds | Wait one interval, or call `POST /api/replication/flush` on the node. |
| Reports are empty or fail | Reports are computed on `hera` | Start `hera` and confirm it has the 500-row fragment. |
| Demo rows remain after testing | Lab rows are soft-deleted, not physically removed | Run the loader with `--reset`, or delete IDs `9200`-`9299` on all nodes. |
| `npm test` fails on port binding | Test ports are in use | Set `TEST_BASE_PORT` and `TEST_DEMO_PORT` to free ranges. |

### Useful diagnostic endpoints

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/cluster/summary | ConvertTo-Json -Depth 6
Invoke-RestMethod "http://127.0.0.1:3000/api/cluster/outbox?status=PENDING" | ConvertTo-Json -Depth 6
Invoke-RestMethod http://127.0.0.1:3000/api/local/stats
```

---

## Quick checklist

- [ ] `npm install` completed
- [ ] `sql/common.sql` applied
- [ ] `sql/local-databases.sql` applied
- [ ] `mco2` user granted access to all three databases
- [ ] `.env` created with password and shared `INTERNAL_TOKEN`
- [ ] Loaded `500 / 250 / 250` rows into `stadvdb_mco2` / `stadvdb_artemis` / `stadvdb_athena`
- [ ] Three terminals running on ports `3000` / `3001` / `3002`
- [ ] Health checks return the correct node names
- [ ] `npm run smoke` passes `14/14` on all three nodes
- [ ] `/api/cluster/summary` reports `CONSISTENT`
- [ ] `npm test` passes
