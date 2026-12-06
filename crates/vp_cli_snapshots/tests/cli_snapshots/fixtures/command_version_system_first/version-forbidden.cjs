const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

// Set the range after the runner starts so its own node shim need not resolve it.
writeFileSync('package.json', JSON.stringify({ name: 'version', engines: { node: '>=20' } }));
const systemBin = path.resolve('system-bin');
mkdirSync(systemBin);
copyFileSync(process.execPath, path.join(systemBin, 'node'));

// The runner shares js_runtime across cases. Use a case-owned managed directory.
const managedBin = path.join(process.env.VP_HOME, 'package_manager/npm/0.0.1/npm/bin');
mkdirSync(managedBin, { recursive: true });
writeFileSync(path.join(managedBin, 'node'), '#!/bin/sh\n: > node-ran\necho v99.0.0\n', {
  mode: 0o755,
});

function reportedNode(...dirs) {
  const output = execFileSync('vp', ['--version'], {
    env: {
      ...process.env,
      VP_ENV_FORBIDDEN: '1',
      PATH: [...dirs, process.env.PATH].join(path.delimiter),
    },
    encoding: 'utf8',
    timeout: 10000,
  }).replace(/\x1b\[[0-9;]*m/g, '');
  return /^\s*Node\.js\s{2,}(.+)$/m.exec(output)?.[1].trim();
}

assert.equal(reportedNode(systemBin), process.version);
assert.equal(reportedNode(managedBin, systemBin), 'Not found');
assert.ok(!existsSync('node-ran'), 'vp --version ran the managed Node.js');
console.log('Only the system Node.js first on PATH was reported.');
