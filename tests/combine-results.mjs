/**
 * Rebuilds tests/results/summary.json from the two experiment CSVs, so a run
 * that used --only=concurrency or --only=recovery does not erase the other
 * matrix from the summary.
 *
 *   node tests/combine-results.mjs
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.join(HERE, 'results');

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (char !== '\r') {
      cell += char;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }

  const [header, ...body] = rows.filter((item) => item.length > 1 || item[0] !== '');
  return body.map((values) => Object.fromEntries(header.map((key, index) => [key, values[index] ?? ''])));
}

function summarize(rows) {
  return {
    total: rows.length,
    pass: rows.filter((row) => row.pass === 'PASS').length,
    fail: rows.filter((row) => row.pass === 'FAIL').length,
    by_case: Object.fromEntries([...new Set(rows.map((row) => row.case_id))].map((caseId) => {
      const subset = rows.filter((row) => row.case_id === caseId);
      return [caseId, {
        total: subset.length,
        pass: subset.filter((row) => row.pass === 'PASS').length,
        fail: subset.filter((row) => row.pass === 'FAIL').length,
        duration_ms: {
          min: Math.min(...subset.map((row) => Number(row.duration_ms))),
          median: median(subset.map((row) => Number(row.duration_ms))),
          max: Math.max(...subset.map((row) => Number(row.duration_ms))),
        },
      }];
    })),
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function readRows(name) {
  try {
    return parseCsv(await readFile(path.join(RESULTS, name), 'utf8'));
  } catch {
    return [];
  }
}

async function readPreviousSummary() {
  try {
    return JSON.parse(await readFile(path.join(RESULTS, 'summary.json'), 'utf8'));
  } catch {
    return {};
  }
}

const previous = await readPreviousSummary();
const concurrencyRows = await readRows('concurrency.csv');
const recoveryRows = await readRows('recovery.csv');

const byIsolation = {};
for (const row of concurrencyRows) {
  byIsolation[row.isolation] ||= [];
  byIsolation[row.isolation].push(Number(row.duration_ms));
}

const summary = {
  base: previous.base || 'http://103.231.240.136:10064',
  started_at: [previous.started_at, ...concurrencyRows.map((row) => row.started_at), ...recoveryRows.map((row) => row.started_at)]
    .filter(Boolean)
    .sort()[0],
  finished_at: new Date().toISOString(),
  concurrency: summarize(concurrencyRows),
  concurrency_by_isolation: Object.fromEntries(Object.entries(byIsolation).map(([level, values]) => [level, {
    total: values.length,
    median_duration_ms: median(values),
    min_duration_ms: Math.min(...values),
    max_duration_ms: Math.max(...values),
  }])),
  recovery: summarize(recoveryRows),
  verify_before: previous.verify_before || null,
  verify_after: previous.verify_after || null,
};

await writeFile(path.join(RESULTS, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
