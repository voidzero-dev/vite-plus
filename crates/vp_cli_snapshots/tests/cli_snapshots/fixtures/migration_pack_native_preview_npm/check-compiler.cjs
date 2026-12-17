const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

const cli = createRequire(require.resolve('vite-plus/package.json'));
const core = createRequire(cli.resolve('vite/package.json'));
const tool = createRequire(require.resolve('compiler-tool/package.json'));

assert.equal(core.resolve('typescript/package.json'), require.resolve('typescript/package.json'));
assert.equal(
  core('typescript/package.json').version,
  require('./package.json').devDependencies.typescript,
);
assert.equal(tool('typescript/package.json').version, '5.9.3');
