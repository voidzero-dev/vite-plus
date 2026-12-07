const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

// Invoke the vp shims directly: the node shim puts the bundled npm first on PATH.
const run = (tool) =>
  execFileSync(join(process.env.VP_HOME, 'bin', tool), ['--version'], { encoding: 'utf8' }).trim();

for (const tool of ['npm', 'npx']) {
  assert.equal(run(tool), process.argv[2], tool);
}
console.log('npm and npx shims use the pinned packageManager version');
