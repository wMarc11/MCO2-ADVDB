// Preloaded with `node --require .../memory-db-hook.js src/server.js`.
// It swaps src/db.js for the in-memory implementation before the app loads it.
const path = require('path');

const memory = require('./memory-db');
const dbPath = require.resolve(path.join(__dirname, '..', 'src', 'db.js'));

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: memory,
  children: [],
  paths: [],
};
