// Loads the V2 dataset into THIS node's local MySQL.
const fs = require('fs');
const path = require('path');
const cfg = require('../src/config');
const { withTransaction } = require('../src/db');

// Read flags like --node=artemis or --reset (just gets command line arguments)
const arg = (name, fallback) => {
  const argument = process.argv.find(arg => arg.startsWith(`--${name}=`));
  return argument ? argument.slice(name.length + 3) : fallback;
};

const node = arg('node', cfg.nodeId);

const file = arg(
  'file',
  path.resolve(__dirname, '..', '..', 'Dataset', 'V2 (500 rows)', 'trips_table.sql')
);

const reset = process.argv.includes('--reset');
const dryRun = process.argv.includes('--dry-run');

const validNodes = ['hera', 'artemis', 'athena'];


if (!validNodes.includes(node)) {
  throw new Error(`Invalid --node "${node}"`);
}

// Read and parse the SQL dataset and pull tuples that matches our current schema like (1,'Vendor','2025-01-04 08:00:00','2025-01-04 08:20:00',1.2,9.5)
const text = fs.readFileSync(file, 'utf8');
const regex = /\((\d+),'((?:[^'\\]|\\.)*)','([^']*)','([^']*)',([\d.]+),([\d.]+)\)/g;

const rows = [];

for (const match of text.matchAll(regex)) {
  const id = Number(match[1]);

  // Ask config.js who owns the row to only keep records assigned to this node
  if (!cfg.ownsRow(node, id)) continue;

  rows.push([id, match[2], match[3], match[4], Number(match[5]), Number(match[6])]);
}

if (rows.length === 0) {
  throw new Error('No rows parsed. Check the dataset path/format.');
}

// Load records into MySQL
async function main() {

  // Preview the number of records without modifying the database
  if (dryRun) {
    console.log(`[${node}] DRY RUN: ${rows.length} rows (no DB writes)`);
    return;
  }

  const sql = 'INSERT INTO trips (trip_id, vendor_name, tpep_pickup_datetime, tpep_dropoff_datetime, trip_distance, total_amount) VALUES ?';
  const batchSize = 500;

  // Reset and load in one transaction so a failed reload cannot leave the node
  // with half of the old data and half of the new data.
  const result = await withTransaction(async (conn) => {
    if (reset) {
      await conn.query('DELETE FROM outbox');
      await conn.query('DELETE FROM replication_log');
      await conn.query('DELETE FROM node_state');
      await conn.query('DELETE FROM trips');
      console.log(`[${node}] cleared trips, outbox, replication_log, and node_state`);
    }

    for (let i = 0; i < rows.length; i += batchSize) {
      await conn.query(sql, [rows.slice(i, i + batchSize)]);
    }

    const [counted] = await conn.query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_amount),0) AS total
       FROM trips`
    );
    return counted[0];
  });

  // Display the final database record count and total amount
  console.log(`[${node}] loaded ${rows.length} rows | table now has ${result.n}, total=${result.total}`);
  console.log(`[${node}] source: ${file}`);
}

main().catch(e => {
  console.error(`[${node}] ${e.message}`);
  process.exit(1);
});