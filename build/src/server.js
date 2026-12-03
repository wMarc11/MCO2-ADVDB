// This is the web server for one node
const express = require('express');
const path = require('path');
const cfg = require('./config');
const db = require('./db');
const replicationRoutes = require('./routes/replication');
const replicationController = require('./controllers/replication_controller');
const repl = require('./controllers/replication_helpers');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use(replicationController.router);
app.use('/replicate', replicationRoutes);

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Quick proof that the correct node is alive
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    node: cfg.nodeId,
    role: cfg.role,
    fragment: cfg.fragment,
  });
});

// Read a few live rows from THIS node's local MySQL
app.get('/api/trips', wrap(async (req, res) => {
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 10, 100));
  const rows = await db.query(
    'SELECT * FROM trips WHERE is_deleted = 0 ORDER BY trip_id LIMIT ?',
    [limit]
  );
  res.json({ node: cfg.nodeId, rows });
}));

// Count and total live rows, used to inspect this node's local copy.
app.get('/api/verify', wrap(async (req, res) => {
  const [r] = await db.query(
    `SELECT COUNT(*) AS row_count, COALESCE(SUM(total_amount), 0) AS total_amount
     FROM trips WHERE is_deleted = 0`
  );
  res.json({ node: cfg.nodeId, rows: r.row_count, total_amount: r.total_amount });
}));

// Catch errors and return JSON instead of crashing
app.use((err, req, res, next) => {
  console.error(`[${cfg.nodeId}]`, err.message);
  res.status(err.status || 500).json({ error: err.message, node: cfg.nodeId });
});

app.listen(cfg.port, () => {
  console.log(`[${cfg.nodeId}] role=${cfg.role} fragment=${cfg.fragment} listening on :${cfg.port}`);
  if (!process.env.INTERNAL_TOKEN) {
    console.warn(`[${cfg.nodeId}] INTERNAL_TOKEN is not set; using the development default`);
  }
  repl.startWorker();
});
