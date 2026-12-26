const assert = require('node:assert/strict');
const fs = require('node:fs');

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const vitest = JSON.parse(fs.readFileSync('node_modules/vitest/package.json', 'utf8'));
assert.equal(pkg.devDependencies.vitest, 'catalog:');
assert.equal(pkg.resolutions.vitest, vitest.version);

for (const file of ['package.json', '.yarnrc.yml', 'yarn.lock']) {
  if (process.argv[2] === 'first') {
    fs.copyFileSync(file, file + '.before');
  } else {
    assert.deepEqual(fs.readFileSync(file), fs.readFileSync(file + '.before'), file);
  }
}
