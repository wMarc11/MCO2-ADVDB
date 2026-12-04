const cfg = require('../config');

function baseUrl(node) {
  const configured = cfg.peers[node];
  if (!configured || String(configured).trim() === '') {
    const err = new Error(`No URL configured for ${node}`);
    err.unreachable = true;
    throw err;
  }

  const trimmed = String(configured).trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function networkError(node, err) {
  let reason = err.message;
  if (err.cause && err.cause.code) reason = err.cause.code;
  const error = new Error(`${node} unreachable: ${reason}`);
  error.unreachable = true;
  error.cause = err;
  return error;
}

async function parseResponse(node, res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let message = `${node} replied ${res.status}`;
    if (data && data.error) message = data.error;
    const error = new Error(message);
    error.status = res.status;
    error.unreachable = false;
    throw error;
  }
  return { status: res.status, data };
}

async function request(node, method, path, body) {
  const upper = String(method || 'GET').toUpperCase();
  const headers = { 'x-internal-token': cfg.internalToken };
  const init = {
    method: upper,
    headers,
    signal: AbortSignal.timeout(cfg.requestTimeoutMs),
  };

  if (body !== undefined && upper !== 'GET' && upper !== 'HEAD') {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(`${baseUrl(node)}${path}`, init);
  } catch (err) {
    if (err.unreachable) throw err;
    throw networkError(node, err);
  }

  return parseResponse(node, res);
}

const post = (node, path, body) => request(node, 'POST', path, body);
const get = (node, path) => request(node, 'GET', path);

module.exports = { request, post, get };
