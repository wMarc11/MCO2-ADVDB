// Text-based reports over the full dataset.
//
// Reports are computed on hera because it holds the complete replica; a shard
// forwards the request. Every report is returned as a JSON table (columns +
// rows) for display in the web UI.
const express = require('express');
const cfg = require('../config');
const db = require('../db');
const transport = require('./transport');
const { HttpError } = require('./replication_helpers');
const { clusterSummaryData } = require('./catalog_controller');
const { wrap, isDatabaseUnavailable } = require('./controller_utils');

const router = express.Router();

const number = (value) => (value === null || value === undefined ? null : Number(value));

const REPORTS = {
  'vendor-summary': {
    title: 'Trips and revenue by vendor',
    description: 'Live trips grouped by vendor, with total revenue and average distance.',
    columns: [
      { key: 'vendor_name', label: 'Vendor' },
      { key: 'trips', label: 'Trips' },
      { key: 'total_amount', label: 'Total amount' },
      { key: 'avg_amount', label: 'Avg amount' },
      { key: 'avg_distance', label: 'Avg distance (mi)' },
    ],
    async run() {
      const rows = await db.query(
        `SELECT vendor_name,
                COUNT(*) AS trips,
                ROUND(SUM(total_amount), 2) AS total_amount,
                ROUND(AVG(total_amount), 2) AS avg_amount,
                ROUND(AVG(trip_distance), 2) AS avg_distance
         FROM trips
         WHERE is_deleted = 0
         GROUP BY vendor_name
         ORDER BY total_amount DESC`
      );
      return rows.map((row) => ({
        vendor_name: row.vendor_name,
        trips: number(row.trips),
        total_amount: number(row.total_amount),
        avg_amount: number(row.avg_amount),
        avg_distance: number(row.avg_distance),
      }));
    },
  },

  'daily-activity': {
    title: 'Trips and revenue by day',
    description: 'Live trips grouped by pickup date, ordered by date.',
    columns: [
      { key: 'day', label: 'Pickup date' },
      { key: 'trips', label: 'Trips' },
      { key: 'total_amount', label: 'Total amount' },
      { key: 'avg_distance', label: 'Avg distance (mi)' },
    ],
    async run() {
      const rows = await db.query(
        `SELECT DATE(tpep_pickup_datetime) AS day,
                COUNT(*) AS trips,
                ROUND(SUM(total_amount), 2) AS total_amount,
                ROUND(AVG(trip_distance), 2) AS avg_distance
         FROM trips
         WHERE is_deleted = 0
         GROUP BY DATE(tpep_pickup_datetime)
         ORDER BY day`
      );
      return rows.map((row) => ({
        day: row.day,
        trips: number(row.trips),
        total_amount: number(row.total_amount),
        avg_distance: number(row.avg_distance),
      }));
    },
  },

  'distance-bands': {
    title: 'Trip distance distribution',
    description: 'Live trips bucketed by distance, with counts, revenue and share.',
    columns: [
      { key: 'band', label: 'Distance band' },
      { key: 'trips', label: 'Trips' },
      { key: 'share', label: 'Share (%)' },
      { key: 'total_amount', label: 'Total amount' },
    ],
    async run() {
      const rows = await db.query(
        `SELECT CASE
                  WHEN trip_distance < 1 THEN 'under 1 mi'
                  WHEN trip_distance < 3 THEN '1 to 3 mi'
                  WHEN trip_distance < 5 THEN '3 to 5 mi'
                  WHEN trip_distance < 10 THEN '5 to 10 mi'
                  ELSE '10 mi and over'
                END AS band,
                COUNT(*) AS trips,
                ROUND(SUM(total_amount), 2) AS total_amount
         FROM trips
         WHERE is_deleted = 0
         GROUP BY band`
      );
      const order = ['under 1 mi', '1 to 3 mi', '3 to 5 mi', '5 to 10 mi', '10 mi and over'];
      const total = rows.reduce((sum, row) => sum + Number(row.trips), 0);
      return rows
        .map((row) => ({
          band: row.band,
          trips: number(row.trips),
          share: total ? Math.round((Number(row.trips) / total) * 1000) / 10 : 0,
          total_amount: number(row.total_amount),
        }))
        .sort((a, b) => order.indexOf(a.band) - order.indexOf(b.band));
    },
  },

  'deleted-records': {
    title: 'Deleted records (tombstones)',
    description: 'Soft-deleted rows kept for replication convergence.',
    columns: [
      { key: 'trip_id', label: 'Trip ID' },
      { key: 'vendor_name', label: 'Vendor' },
      { key: 'total_amount', label: 'Total amount' },
      { key: 'last_origin', label: 'Last origin' },
      { key: 'last_modified', label: 'Last modified' },
    ],
    async run() {
      const rows = await db.query(
        `SELECT trip_id, vendor_name, total_amount, last_origin, last_modified
         FROM trips
         WHERE is_deleted = 1
         ORDER BY trip_id
         LIMIT 1000`
      );
      return rows.map((row) => ({
        trip_id: number(row.trip_id),
        vendor_name: row.vendor_name,
        total_amount: number(row.total_amount),
        last_origin: row.last_origin,
        last_modified: number(row.last_modified),
      }));
    },
  },

  'consistency-audit': {
    title: 'Fragmentation and consistency audit',
    description: 'Per-node row counts and totals, checked against the fragment invariant.',
    columns: [
      { key: 'node', label: 'Node' },
      { key: 'role', label: 'Role' },
      { key: 'live_rows', label: 'Live rows' },
      { key: 'deleted_rows', label: 'Deleted rows' },
      { key: 'live_even', label: 'Even ids' },
      { key: 'live_odd', label: 'Odd ids' },
      { key: 'live_total', label: 'Total amount' },
    ],
    async run() {
      const summary = await clusterSummaryData();
      const roles = { hera: 'central (full copy)', artemis: 'shard (even)', athena: 'shard (odd)' };
      return Object.entries(summary.nodes).map(([node, stats]) => ({
        node,
        role: roles[node] || '',
        live_rows: stats.reached ? stats.live_rows : null,
        deleted_rows: stats.reached ? stats.deleted_rows : null,
        live_even: stats.reached ? stats.live_even : null,
        live_odd: stats.reached ? stats.live_odd : null,
        live_total: stats.reached ? stats.live_total : null,
      }));
    },
  },
};

function reportCatalog() {
  return Object.entries(REPORTS).map(([id, report]) => ({
    id,
    title: report.title,
    description: report.description,
    columns: report.columns,
  }));
}

async function computeReport(id) {
  const report = REPORTS[id];
  if (!report) throw new HttpError(404, `Unknown report: ${id}`);

  if (cfg.nodeId === 'hera') {
    try {
      return {
        title: report.title,
        columns: report.columns,
        rows: await report.run(),
        served_by: 'hera',
      };
    } catch (err) {
      if (!isDatabaseUnavailable(err)) throw err;
      const rows = await reportFromShards(id);
      return { title: report.title, columns: report.columns, rows, served_by: 'shards', fallback_from: 'hera' };
    }
  }

  try {
    const { data } = await transport.get('hera', `/api/reports/${id}`);
    return {
      title: data.title || report.title,
      columns: data.columns || report.columns,
      rows: data.rows || [],
      served_by: data.served_by || 'hera',
    };
  } catch (err) {
    if (isDatabaseUnavailable(err) || err.unreachable) {
      try {
        const rows = await reportFromShards(id);
        return { title: report.title, columns: report.columns, rows, served_by: 'shards', fallback_from: 'hera' };
      } catch (fallbackError) {
        throw new HttpError(503, `Report ${id} could not use Hera or both shards (${fallbackError.message})`);
      }
    }
    throw new HttpError(503, `Report ${id} is served by hera, which is unreachable (${err.message})`);
  }
}

// Reports normally run on Hera's complete copy. When Hera is unavailable,
// gather the two parity fragments and calculate the same summaries here.
async function reportFromShards(id) {
  async function readAll(node) {
    const rows = [];
    let offset = 0;
    while (true) {
      const { data } = await transport.get(node, `/api/local/trips?limit=200&offset=${offset}&include_deleted=true`);
      const batch = data.rows || [];
      rows.push(...batch);
      if (batch.length < 200 || rows.length >= Number(data.total || 0)) break;
      offset += batch.length;
    }
    return rows;
  }

  const [artemis, athena] = await Promise.all([readAll('artemis'), readAll('athena')]);
  const allRows = [...artemis, ...athena];
  const liveRows = allRows.filter((row) => Number(row.is_deleted) === 0);

  if (id === 'vendor-summary') {
    const grouped = new Map();
    for (const row of liveRows) {
      const key = row.vendor_name || '';
      const item = grouped.get(key) || { vendor_name: key, trips: 0, total: 0, distance: 0 };
      item.trips += 1;
      item.total += Number(row.total_amount) || 0;
      item.distance += Number(row.trip_distance) || 0;
      grouped.set(key, item);
    }
    return [...grouped.values()].map((item) => ({
      vendor_name: item.vendor_name,
      trips: item.trips,
      total_amount: Math.round(item.total * 100) / 100,
      avg_amount: Math.round((item.total / item.trips) * 100) / 100,
      avg_distance: Math.round((item.distance / item.trips) * 100) / 100,
    })).sort((a, b) => b.total_amount - a.total_amount);
  }

  if (id === 'daily-activity') {
    const grouped = new Map();
    for (const row of liveRows) {
      const day = String(row.tpep_pickup_datetime || '').slice(0, 10);
      const item = grouped.get(day) || { day, trips: 0, total: 0, distance: 0 };
      item.trips += 1;
      item.total += Number(row.total_amount) || 0;
      item.distance += Number(row.trip_distance) || 0;
      grouped.set(day, item);
    }
    return [...grouped.values()].sort((a, b) => a.day.localeCompare(b.day)).map((item) => ({
      day: item.day,
      trips: item.trips,
      total_amount: Math.round(item.total * 100) / 100,
      avg_distance: Math.round((item.distance / item.trips) * 100) / 100,
    }));
  }

  if (id === 'distance-bands') {
    const labels = ['under 1 mi', '1 to 3 mi', '3 to 5 mi', '5 to 10 mi', '10 mi and over'];
    const grouped = new Map(labels.map((label) => [label, { band: label, trips: 0, total_amount: 0 }]));
    for (const row of liveRows) {
      const distance = Number(row.trip_distance) || 0;
      const band = distance < 1 ? labels[0] : distance < 3 ? labels[1] : distance < 5 ? labels[2] : distance < 10 ? labels[3] : labels[4];
      const item = grouped.get(band);
      item.trips += 1;
      item.total_amount += Number(row.total_amount) || 0;
    }
    const total = liveRows.length;
    return labels.map((label) => grouped.get(label)).map((item) => ({
      ...item,
      share: total ? Math.round((item.trips / total) * 1000) / 10 : 0,
      total_amount: Math.round(item.total_amount * 100) / 100,
    }));
  }

  if (id === 'deleted-records') {
    return allRows.filter((row) => Number(row.is_deleted) === 1)
      .sort((a, b) => Number(a.trip_id) - Number(b.trip_id)).slice(0, 1000)
      .map((row) => ({
        trip_id: number(row.trip_id),
        vendor_name: row.vendor_name,
        total_amount: number(row.total_amount),
        last_origin: row.last_origin,
        last_modified: number(row.last_modified),
      }));
  }

  if (id === 'consistency-audit') {
    const stats = (nodeRows) => {
      const live = nodeRows.filter((row) => Number(row.is_deleted) === 0);
      return {
        reached: true,
        live_rows: live.length,
        deleted_rows: nodeRows.length - live.length,
        live_even: live.filter((row) => Math.abs(Number(row.trip_id)) % 2 === 0).length,
        live_odd: live.filter((row) => Math.abs(Number(row.trip_id)) % 2 === 1).length,
        live_total: live.reduce((sum, row) => sum + (Number(row.total_amount) || 0), 0),
      };
    };
    const role = { hera: 'central (full copy)', artemis: 'shard (even)', athena: 'shard (odd)' };
    return [
      { node: 'hera', role: role.hera, live_rows: null, deleted_rows: null, live_even: null, live_odd: null, live_total: null },
      ...[['artemis', artemis], ['athena', athena]].map(([node, nodeRows]) => {
        const summary = stats(nodeRows);
        return { node, role: role[node], live_rows: summary.live_rows, deleted_rows: summary.deleted_rows, live_even: summary.live_even, live_odd: summary.live_odd, live_total: summary.live_total };
      }),
    ];
  }

  throw new HttpError(503, `Report ${id} has no shard fallback`);
}

router.get('/api/reports', (req, res) => {
  res.json({ node: cfg.nodeId, reports: reportCatalog() });
});

router.get('/api/reports/:id', wrap(async (req, res) => {
  const id = String(req.params.id);
  const report = await computeReport(id);

  res.json({
    node: cfg.nodeId,
    report: id,
    title: report.title,
    served_by: report.served_by,
    ...(report.fallback_from ? { fallback_from: report.fallback_from } : {}),
    generated_at: new Date().toISOString(),
    columns: report.columns,
    row_count: report.rows.length,
    rows: report.rows,
  });
}));

module.exports = { router, REPORTS, reportCatalog, computeReport };
