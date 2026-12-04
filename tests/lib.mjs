import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';

export const NODES = {
  central: process.env.TEST_CENTRAL || process.env.URL_CENTRAL || 'http://127.0.0.1:3000',
  'shard-a': process.env.TEST_SHARD_A || process.env.URL_SHARD_A || 'http://127.0.0.1:3001',
  'shard-b': process.env.TEST_SHARD_B || process.env.URL_SHARD_B || 'http://127.0.0.1:3002',
};

export const ISO_LEVELS = ['READ_UNCOMMITTED', 'READ_COMMITTED', 'REPEATABLE_READ', 'SERIALIZABLE'];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function req(base, urlPath, opts = {}) {
  const started = Date.now();
  try {
    const res = await fetch(base + urlPath, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    return { ok: res.ok, status: res.status, data, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, status: 0, data: { error: err.message }, ms: Date.now() - started };
  }
}

export function csv(file, header, row) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const isNew = !fs.existsSync(file);
  const escape = (v) => {
    const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  if (isNew) fs.appendFileSync(file, header.join(',') + '\n');
  fs.appendFileSync(file, Object.values(row).map(escape).join(',') + '\n');
}

/** Compare the central full copy against the two disjoint fragments. */
export async function verifyAll(tripId) {
  const [c, a, b] = await Promise.all([
    req(NODES.central, `/api/verify${tripId ? '?trip_id=' + tripId : ''}`),
    req(NODES['shard-a'], `/api/verify${tripId ? '?trip_id=' + tripId : ''}`),
    req(NODES['shard-b'], `/api/verify${tripId ? '?trip_id=' + tripId : ''}`),
  ]);
  const okHttp = c.ok && a.ok && b.ok;
  const central = c.data || {}, sa = a.data || {}, sb = b.data || {};
  const sum = Number(sa.total_amount || 0) + Number(sb.total_amount || 0);
  const rows = Number(sa.rows || 0) + Number(sb.rows || 0);
  const consistent = okHttp && Number(central.total_amount) === sum && Number(central.rows) === rows;
  let rowAgrees = true;
  if (tripId && central.row) {
    const owner = Number(tripId) % 2 === 0 ? sa : sb;
    if (owner.row) rowAgrees = Number(owner.row.total_amount) === Number(central.row.total_amount);
  }
  return { consistent: consistent && rowAgrees, central, 'shard-a': sa, 'shard-b': sb };
}

export async function waitForConvergence(tripId, tries = 15, gapMs = 800) {
  for (let i = 0; i < tries; i += 1) {
    const v = await verifyAll(tripId);
    if (v.consistent) return { converged: true, attempts: i + 1, verify: v };
    await sleep(gapMs);
  }
  return { converged: false, attempts: tries, verify: await verifyAll(tripId) };
}

export async function resetRow(tripId, amount = 100.00) {
  await req(NODES.central, '/api/admin/reset-trip', {
    method: 'POST', body: { trip_id: tripId, total_amount: amount },
  });
  return waitForConvergence(tripId);
}

export function amountOf(res) {
  return res && res.data && res.data.row ? Number(res.data.row.total_amount) : null;
}
