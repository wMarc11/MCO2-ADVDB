// One shared pool of MySQL connections for this node
// Requests borrow a connection and give it back when done
const mysql = require('mysql2/promise');
const cfg = require('./config');

const pool = mysql.createPool({
  host: cfg.db.host,
  port: cfg.db.port,
  user: cfg.db.user,
  password: cfg.db.password,
  database: cfg.db.database,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  // Keep DATETIME values as strings so replicas do not shift them through
  // Node's local timezone when a full row is placed in the outbox.
  dateStrings: true,
});

// A tiny helper to run SQL and give back just the rows
async function query(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

// Only these values may be interpolated into SET TRANSACTION. The isolation
// level comes from an HTTP body, so it must never be concatenated unchecked.
const ISOLATION_LEVELS = Object.freeze([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

function isolationLevel(value) {
  const level = String(value || 'REPEATABLE READ').trim().toUpperCase();
  if (!ISOLATION_LEVELS.includes(level)) {
    const err = new Error('Invalid isolation level');
    err.status = 400;
    throw err;
  }
  return level;
}

async function withTransaction(fn, { isolation = 'REPEATABLE READ' } = {}) {
  const level = isolationLevel(isolation);
  const conn = await pool.getConnection();
  try {
    await conn.query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { pool, query, withTransaction, isolationLevel, ISOLATION_LEVELS };
