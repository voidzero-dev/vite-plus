// Print the environment rows of `vp --version`; the tool rows depend on the
// packed vite-plus build. Snapshots mask version numbers, so compare them here.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');

const mode = process.argv[2];
const output = execFileSync('vp', ['--version'], { encoding: 'utf8', timeout: 10000 }).replace(
  /\x1b\[[0-9;]*m/g,
  '',
);
const environment = output.slice(output.indexOf('Environment:')).trimEnd();
console.log(environment);

const row = (label) => environment.match(new RegExp(`^\\s*${label}\\s{2,}(.+)$`, 'm'))?.[1].trim();
const pinnedNode = `v${readFileSync('.node-version', 'utf8').trim()}`;
// This script runs on the system Node.js, first on PATH.
assert.notEqual(process.version, pinnedNode);
if (mode === 'managed') {
  assert.equal(row('Node.js'), `${pinnedNode} (.node-version)`);
  assert.equal(row('Package manager'), 'pnpm default');
} else {
  assert.equal(row('Node.js'), process.version);
  const expected = {
    system: 'pnpm v11.29.0',
    devEngines: 'pnpm v11.22.0',
    yarnPath: 'yarn default',
    pinned: 'pnpm v10.18.0',
  };
  assert.equal(row('Package manager'), expected[mode]);
}
assert.ok(!existsSync('pnpm-ran'), 'vp --version ran the system pnpm');
assert.ok(!existsSync('yarn-ran'), 'vp --version ran Yarn');
console.log(`${mode}: the rows match`);
