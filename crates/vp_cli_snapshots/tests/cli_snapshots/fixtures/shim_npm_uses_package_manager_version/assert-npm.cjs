const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { delimiter, join } = require('node:path');

// Start each probe at the shim even though the parent Node process injected npm and npx.
const env = {
  ...process.env,
  PATH: [join(process.env.VP_HOME, 'bin'), '/usr/bin', '/bin'].join(delimiter),
  VP_PATH_INJECTED_TOOLS: '',
};
const run = (tool) =>
  execFileSync(join(process.env.VP_HOME, 'bin', tool), ['--version'], {
    encoding: 'utf8',
    env,
  }).trim();

for (const tool of ['npm', 'npx']) {
  assert.equal(run(tool), process.argv[2], tool);
}
console.log('npm and npx shims use the pinned packageManager version');
