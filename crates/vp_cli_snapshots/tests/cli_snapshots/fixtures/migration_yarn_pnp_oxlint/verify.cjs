const assert = require('node:assert/strict');
const fs = require('node:fs');

// Keep the original import in rules.ts as the only source reference.
const name = ['@oxlint', 'plugins'].join('/');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
// Vite+ also brings the provider in transitively. Only inspect the workspace entry.
const workspace = fs
  .readFileSync('yarn.lock', 'utf8')
  .split(/\r?\n\r?\n/)
  .find((block) => block.startsWith('"pnp-rules@workspace:.":'));
const required = process.argv[3] === 'required';
assert.ok(workspace?.includes('vite-plus:'));
assert.match(fs.readFileSync('rules.ts', 'utf8'), /vite-plus\/lint\/plugins/);
assert.equal(Object.hasOwn(pkg.devDependencies, name), required);
assert.equal(workspace.includes(name), required);

for (const file of ['package.json', 'yarn.lock']) {
  if (process.argv[2] === 'first') {
    fs.copyFileSync(file, file + '.before');
  } else {
    assert.deepEqual(fs.readFileSync(file), fs.readFileSync(file + '.before'), file);
  }
}
