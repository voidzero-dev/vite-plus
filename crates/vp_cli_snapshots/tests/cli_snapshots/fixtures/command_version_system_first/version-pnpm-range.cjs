const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { delimiter, join, resolve } = require('node:path');
const { readVersions, runVp, writeExecutable } = require('./helpers.cjs');

// Use a private runtime cache. The runner shares its own Node.js installs across cases.
const home = resolve('range-home');
const nodes = join(home, 'js_runtime/node');
const bin = resolve('system-pnpm/bin');
const env = {
  ...process.env,
  VP_HOME: home,
  VP_PATH_INJECTED_TOOLS: '',
  VP_NODE_DIST_MIRROR: 'http://127.0.0.1:1',
  NPM_CONFIG_REGISTRY: 'http://127.0.0.1:1',
  PATH: [bin, process.env.PATH].join(delimiter),
  TEST_NODE: process.execPath,
};
delete env.VP_NODE_VERSION;
delete env.PNPM_CONFIG_PM_ON_FAIL;
delete env.pnpm_config_pm_on_fail;

function cacheNode(version) {
  writeExecutable(
    join(nodes, version, 'bin/node'),
    `set -eu
if [ "$1" = "--version" ]; then echo v${version}; else exec "$TEST_NODE" "$@"; fi`,
  );
}

function pnpm(file, version) {
  // Model the JS launcher's startup check and run the project's preinstall script.
  writeExecutable(
    file,
    `set -eu
: > pnpm-ran
runtime=$(node --version)
if [ "${version}" = 11.29.0 ] && [ "$runtime" = v20.20.2 ]; then exit 1; fi
if [ "$1" = "--version" ]; then echo ${version}; exit; fi
export npm_config_user_agent="pnpm/${version} node/$runtime"
exec /bin/sh -c "$(node -p 'require("./package.json").scripts.preinstall')"`,
  );
}

mkdirSync(nodes, { recursive: true });
writeFileSync(
  join(nodes, 'index_cache.json'),
  JSON.stringify({
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    source_fingerprint: `sha256.${createHash('sha256').update(env.VP_NODE_DIST_MIRROR).digest('hex')}`,
    versions: ['26.14.0', '24.23.0', '20.20.2'].map((v) => ({ version: `v${v}`, lts: 'Fixture' })),
  }),
);
pnpm(join(bin, 'pnpm'), '11.29.0');
pnpm(join(home, 'package_manager/pnpm/10.34.9/pnpm/bin/pnpm'), '10.34.9');
writeFileSync(
  'system-pnpm/package.json',
  JSON.stringify({
    name: 'pnpm',
    version: '11.29.0',
    engines: { node: '>=22.13' },
  }),
);
writeFileSync(
  'package.json',
  JSON.stringify({
    name: 'demo',
    private: true,
    engines: { node: '>=20' },
    devEngines: { packageManager: { name: 'pnpm', version: '10.34.9', onFail: 'warn' } },
    scripts: { preinstall: "node -p 'process.env.npm_config_user_agent'" },
  }),
);
runVp(['env', 'off', 'pnpm'], env);

function reportedPnpm() {
  rmSync('pnpm-ran', { force: true });
  const { packageManager } = readVersions(env);
  assert.ok(!existsSync(join(nodes, '26.14.0')), 'vp --version installed Node.js');
  return /^pnpm v(\S+)/.exec(packageManager)?.[1];
}

function check(node, expected) {
  const reported = reportedPnpm();
  const install = runVp(['install'], env);
  const used = /pnpm\/(\S+) node\/v(\S+)/.exec(install);
  assert.equal(used?.[2], node, install);
  assert.equal(used[1], expected);
  assert.equal(reported, used[1]);
}

// With no matching runtime, install would select the release index version.
assert.equal(reportedPnpm(), '11.29.0');
cacheNode('20.20.2');
check('20.20.2', '10.34.9');
cacheNode('24.23.0');
check('24.23.0', '11.29.0');
env.VP_NODE_VERSION = '20.20.2';
check('20.20.2', '10.34.9');
delete env.VP_NODE_VERSION;
writeFileSync('.node-version', '20.20.2');
check('20.20.2', '10.34.9');
env.VP_NODE_VERSION = '24.23.0';
check('24.23.0', '11.29.0');
console.log(
  'Reported pnpm matches preinstall for both cache states, a pin and a session override.',
);
