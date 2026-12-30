const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

const [flag, value, file, ...extra] = process.argv.slice(2);
assert.deepEqual([flag, value, file], ['--flag', 'value with spaces', 'path\\file']);
assert.equal(process.env.SHIM_TEST_VALUE, 'inherited value');
assert.equal(process.versions.node, readFileSync('.node-version', 'utf8'));
console.log('arguments, environment, cwd, and Node selection preserved');
if (extra.length > 0) {
  console.log(`extra arguments: ${JSON.stringify(extra)}`);
}
process.exit(Number(process.env.SHIM_TEST_EXIT_CODE || 0));
