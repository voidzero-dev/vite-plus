const assert = require('node:assert/strict');
const { existsSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { copySystemNode, readVersions, writeExecutable } = require('./helpers.cjs');

// Set the range after the runner starts so its own node shim need not resolve it.
writeFileSync('package.json', JSON.stringify({ name: 'version', engines: { node: '>=20' } }));
const systemBin = copySystemNode();

// The runner shares js_runtime across cases. Use a case-owned managed directory.
const managedBin = path.join(process.env.VP_HOME, 'package_manager/npm/0.0.1/npm/bin');
writeExecutable(path.join(managedBin, 'node'), ': > node-ran\necho v99.0.0');

function reportedNode(...dirs) {
  return readVersions({
    ...process.env,
    VP_ENV_FORBIDDEN: '1',
    PATH: [...dirs, process.env.PATH].join(path.delimiter),
  }).node;
}

assert.equal(reportedNode(systemBin), process.version);
assert.equal(reportedNode(managedBin, systemBin), 'Not found');
assert.ok(!existsSync('node-ran'), 'vp --version ran the managed Node.js');
console.log('Only the system Node.js first on PATH was reported.');
