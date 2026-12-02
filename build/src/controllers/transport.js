const cfg = require('../config');

function baseUrl(node) {
  const configured = cfg.peers[node];
  if (!configured || String(configured).trim() === '') {
    const err = new Error(`No URL configured for ${node}`);
    err.unreachable = true;
    throw err;
  }

  const trimmed = String(configured).trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function networkError(node, err) {
  const error = new Error(`${node} unreachable: ${err.cause?.code || err.message}`);
  error.unreachable = true;
  error.cause = err;
  return error;
}

async function parseResponse(node, res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data?.error || `${node} replied ${res.status}`);
    error.status = res.status;
    error.unreachable = false;
    throw error;
  }
  return { status: res.status, data };
}

async function post(node, path, body) {
  let res;
  try {
    res = await fetch(`${baseUrl(node)}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': cfg.internalToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    });
  } catch (err) {
    if (err.unreachable) throw err;
    throw networkError(node, err);
  }

  return parseResponse(node, res);
}

async function get(node, path) {
  let res;
  try {
    res = await fetch(`${baseUrl(node)}${path}`, {
      headers: { 'x-internal-token': cfg.internalToken },
      signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    });
  } catch (err) {
    if (err.unreachable) throw err;
    throw networkError(node, err);
  }

  return parseResponse(node, res);
}

module.exports = { post, get };
