const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

delete process.env.PNPM_CONFIG_PM_ON_FAIL;
delete process.env.pnpm_config_pm_on_fail;
execFileSync('vp', ['env', 'off']);
const runtime = process.argv[2] === 'runtime';
const packageManager = { name: 'pnpm', version: runtime ? '10.34.9' : '11.22.0', onFail: 'warn' };
writeFileSync('package.json', JSON.stringify({ name: 'project', devEngines: { packageManager } }));

// Keep both launchers in the case workspace so the runner's Node.js stays untouched.
const bin = path.resolve('pnpm/bin');
mkdirSync(bin, { recursive: true });
writeFileSync(
  'pnpm/package.json',
  JSON.stringify({ name: 'pnpm', version: '11.29.0', engines: { node: '>=22.13' } }),
);
writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\n: > '${path.resolve('pnpm-ran')}'\necho 11.29.0\n`, {
  mode: 0o755,
});

function check(node, expected, overrides = {}, expectedNode = `v${node}`) {
  writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho v${node}\n`, { mode: 0o755 });
  const output = execFileSync('vp', ['--version'], {
    env: { ...process.env, PATH: [bin, process.env.PATH].join(path.delimiter), ...overrides },
    encoding: 'utf8',
    timeout: 10000,
  }).replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(!existsSync('pnpm-ran'), 'vp --version ran the system pnpm');
  assert.equal(/^\s*Node\.js\s{2,}(.+)$/m.exec(output)?.[1].trim(), expectedNode);
  assert.equal(/^\s*Package manager\s{2,}(.+)$/m.exec(output)?.[1].trim(), `pnpm v${expected}`);
}

check('24.23.0', '11.29.0');
if (runtime) {
  check('20.20.2', '10.34.9');
  // Managed Node.js takes precedence over the compatible Node.js on PATH.
  execFileSync('vp', ['env', 'on', 'node']);
  check('24.23.0', '10.34.9', { VP_NODE_VERSION: '20.20.2' }, 'v20.20.2 (VP_NODE_VERSION)');
  console.log('The selected Node.js must satisfy the system pnpm runtime requirement.');
} else {
  const env = { PNPM_CONFIG_PM_ON_FAIL: 'error' };
  check('24.23.0', '11.22.0', env);
  writeFileSync('pnpm-workspace.yaml', 'packages: []\npmOnFail: ignore\n');
  check('24.23.0', '11.29.0');
  check('24.23.0', '11.22.0', env);
  writeFileSync('pnpm-workspace.yaml', 'packages: []\npmOnFail: error\n');
  check('24.23.0', '11.29.0', { pnpm_config_pm_on_fail: 'ignore' });
  check('24.23.0', '11.22.0', { PNPM_CONFIG_PM_ON_FAIL: 'invalid' });
  writeFileSync('package.json', '{"name":"project","packageManager":"pnpm@11.22.0"}');
  check('24.23.0', '11.29.0', { PNPM_CONFIG_PM_ON_FAIL: 'warn' });
  console.log('PNPM_CONFIG_PM_ON_FAIL overrides both onFail and the workspace policy.');
}
