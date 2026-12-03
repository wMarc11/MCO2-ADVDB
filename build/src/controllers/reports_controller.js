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

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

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
    return {
      title: report.title,
      columns: report.columns,
      rows: await report.run(),
      served_by: 'hera',
    };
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
    throw new HttpError(503, `Report ${id} is served by hera, which is unreachable (${err.message})`);
  }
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
    generated_at: new Date().toISOString(),
    columns: report.columns,
    row_count: report.rows.length,
    rows: report.rows,
  });
}));

module.exports = { router, REPORTS, reportCatalog, computeReport };
