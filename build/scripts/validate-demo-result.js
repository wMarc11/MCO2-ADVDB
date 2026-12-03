// Validates a saved demo result against the frozen contract.
//
// Usage:
//   node scripts/validate-demo-result.js path/to/result.json
const fs = require('fs');
const { validateResult } = require('../src/demo/contract');

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/validate-demo-result.js <result.json>');
  process.exit(2);
}

let result;
try {
  result = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (err) {
  console.error(`could not read ${file}: ${err.message}`);
  process.exit(2);
}

const { ok, errors } = validateResult(result);

if (!ok) {
  console.error(`INVALID (${errors.length} problem${errors.length === 1 ? '' : 's'}):`);
  errors.forEach((error) => console.error(` - ${error}`));
  process.exit(1);
}

console.log(
  `OK: ${result.run_id} case=${result.case} variant=${result.variant} ` +
  `verdict=${result.consistency.verdict} items=${result.transactions.length}`
);
