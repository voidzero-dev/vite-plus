const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const [version, pin] = require('./package.json').packageManager.slice('yarn@'.length).split('+');
const registry = process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org';

// The verified cache key includes the byte length of each UTF-8 field.
const hash = createHash('sha256');
for (const field of [pin, registry.replace(/\/+$/, '')]) {
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(Buffer.byteLength(field)));
  hash.update(length).update(field);
}
const key = 'p-' + hash.digest('hex').slice(0, 32);
const cli = join(process.env.VP_HOME, 'package_manager/yarn/.cache-v1', version, key, 'yarn/bin/yarn.js');
assert.ok(lstatSync(cli).isFile());
assert.equal('sha512.' + createHash('sha512').update(readFileSync(cli)).digest('hex'), pin);
console.log(`${cli}: file`);
