const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { readVersions } = require('./helpers.cjs');

const mode = process.argv[2];
const { environment, node, packageManager } = readVersions();
console.log(environment);

const pinnedNode = `v${readFileSync('.node-version', 'utf8').trim()}`;
// This script runs on the system Node.js, first on PATH.
assert.notEqual(process.version, pinnedNode);
if (mode === 'managed') {
  assert.equal(node, `${pinnedNode} (.node-version)`);
  assert.equal(packageManager, 'pnpm default');
} else {
  assert.equal(node, process.version);
  const expected = {
    system: 'pnpm v11.29.0',
    devEngines: 'pnpm v11.22.0',
    yarnPath: 'yarn default',
    pinned: 'pnpm v10.18.0',
  };
  assert.equal(packageManager, expected[mode]);
}
assert.ok(!existsSync('yarn-ran'), 'vp --version ran Yarn');
console.log(`${mode}: the rows match`);
