const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const { dirname, resolve } = require('node:path');

const bundled = require(resolve(
  dirname(process.execPath),
  process.platform === 'win32' ? 'node_modules/npm/package.json' : '../lib/node_modules/npm/package.json',
)).version;

// The node shim puts the bin directory of the selected Node.js first on PATH, so these
// commands do not run the npm and npx shims.
for (const tool of ['npm', 'npx']) {
  assert.equal(execSync(`${tool} --version`, { encoding: 'utf8' }).trim(), bundled);
}
console.log('Node.js children inherit the npm and npx of Node.js');
