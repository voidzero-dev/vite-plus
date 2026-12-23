const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const { dirname, resolve } = require('node:path');

const bundled = require(resolve(
  dirname(process.execPath),
  process.platform === 'win32' ? 'node_modules/npm/package.json' : '../lib/node_modules/npm/package.json',
)).version;

// Clear inherited tool markers so each shim resolves the project configuration itself.
delete process.env.VP_PATH_INJECTED_TOOLS;
for (const tool of ['npm', 'npx']) {
  assert.equal(execSync(`${tool} --version`, { encoding: 'utf8' }).trim(), bundled);
}
console.log('npm and npx use the npm of Node.js');
