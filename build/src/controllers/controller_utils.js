function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const DB_CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'ER_SERVER_SHUTDOWN',
  'ER_SERVER_GONE_ERROR',
]);

function isDatabaseUnavailable(err) {
  const code = err && (err.code || (err.cause && err.cause.code));
  const message = String(err && err.message ? err.message : '');
  return DB_CONNECTION_ERRORS.has(code)
    || /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|PROTOCOL_CONNECTION_LOST|ER_SERVER_SHUTDOWN|ER_SERVER_GONE_ERROR|server has gone away|connection lost|timed out/i.test(message);
}

module.exports = { wrap, httpError, isDatabaseUnavailable };
