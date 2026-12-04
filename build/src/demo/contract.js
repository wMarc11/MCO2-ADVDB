// Frozen contract between the web UI and the scenario implementations.
// Bump SCHEMA_VERSION only when the UI would have to change to render results.
const SCHEMA_VERSION = 1;
const NODES = ['hera', 'artemis', 'athena'];
const OPS = ['read', 'insert', 'update', 'delete'];
const VERDICTS = ['CONSISTENT', 'INCONSISTENT', 'UNKNOWN'];
const MIN_TRIP_ID = 1;
const MAX_TRIP_ID = 4294967295;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateCatalog(payload) {
  const errors = [];
  if (!isObject(payload)) return { ok: false, errors: ['catalog must be an object'] };
  if (!Array.isArray(payload.cases)) return { ok: false, errors: ['cases must be an array'] };

  payload.cases.forEach((entry, index) => {
    const at = `cases[${index}]`;
    if (!isObject(entry)) return errors.push(`${at} must be an object`);
    if (![1, 2, 3].includes(entry.case)) errors.push(`${at}.case must be 1, 2, or 3`);
    if (typeof entry.description !== 'string') errors.push(`${at}.description must be a string`);
    if (!Number.isInteger(entry.default_id) || entry.default_id < MIN_TRIP_ID || entry.default_id > MAX_TRIP_ID) {
      errors.push(`${at}.default_id must be an integer in ${MIN_TRIP_ID}..${MAX_TRIP_ID}`);
    }
    if (!Array.isArray(entry.variants) || !entry.variants.length) {
      errors.push(`${at}.variants must be a non-empty array`);
      return;
    }
    entry.variants.forEach((variant, variantIndex) => {
      if (!isObject(variant) || typeof variant.id !== 'string' || !variant.id || typeof variant.label !== 'string') {
        errors.push(`${at}.variants[${variantIndex}] must be {id: string, label: string}`);
      }
    });
  });

  return { ok: errors.length === 0, errors };
}

function validateResult(result) {
  const errors = [];
  if (!isObject(result)) return { ok: false, errors: ['result must be an object'] };

  if (result.schema_version !== SCHEMA_VERSION) errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  if (typeof result.run_id !== 'string' || !result.run_id) errors.push('run_id must be a non-empty string');
  if (![1, 2, 3].includes(result.case)) errors.push('case must be 1, 2, or 3');
  if (!Number.isInteger(result.item) || result.item < MIN_TRIP_ID || result.item > MAX_TRIP_ID) {
    errors.push(`item must be an integer in ${MIN_TRIP_ID}..${MAX_TRIP_ID}`);
  }

  if (!Array.isArray(result.transactions) || !result.transactions.length) {
    errors.push('transactions must be a non-empty array');
  } else {
    result.transactions.forEach((tx, index) => {
      const at = `transactions[${index}]`;
      if (!isObject(tx)) return errors.push(`${at} must be an object`);
      if (typeof tx.tx !== 'string' || !tx.tx) errors.push(`${at}.tx must be a non-empty string`);
      if (!NODES.includes(tx.node)) errors.push(`${at}.node must be one of ${NODES.join(', ')}`);
      if (!OPS.includes(tx.op)) errors.push(`${at}.op must be one of ${OPS.join(', ')}`);
      if (!Number.isInteger(tx.status)) errors.push(`${at}.status must be an integer`);
      if (tx.op === 'read' && tx.status === 200 && !('served_by' in tx)) {
        errors.push(`${at}.served_by is required for a successful read`);
      }
    });
  }

  if (!isObject(result.snapshots) || !isObject(result.snapshots.before) || !isObject(result.snapshots.after)) {
    errors.push('snapshots.before and snapshots.after are required objects');
  }

  if (!isObject(result.consistency)) {
    errors.push('consistency is required');
  } else {
    if (!VERDICTS.includes(result.consistency.verdict)) {
      errors.push(`consistency.verdict must be one of ${VERDICTS.join(', ')}`);
    }
    if (!Array.isArray(result.consistency.checks)) {
      errors.push('consistency.checks must be an array');
    } else {
      result.consistency.checks.forEach((item, index) => {
        if (!isObject(item) || typeof item.name !== 'string' || typeof item.pass !== 'boolean') {
          errors.push(`consistency.checks[${index}] must be {name: string, pass: boolean}`);
        }
      });
    }
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  SCHEMA_VERSION,
  NODES,
  OPS,
  VERDICTS,
  MIN_TRIP_ID,
  MAX_TRIP_ID,
  validateCatalog,
  validateResult,
};
