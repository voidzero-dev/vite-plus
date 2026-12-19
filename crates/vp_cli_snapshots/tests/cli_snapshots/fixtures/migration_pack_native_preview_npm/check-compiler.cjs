const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

const fromCli = createRequire(require.resolve('vite-plus/package.json'));
const fromCore = createRequire(fromCli.resolve('vite/package.json'));
const fromTool = createRequire(require.resolve('compiler-tool/package.json'));
const compiler = fromCore.resolve('typescript/package.json');

assert.equal(compiler, require.resolve('typescript/package.json'));
assert.equal(require(compiler).version, require('./package.json').devDependencies.typescript);
assert.equal(fromTool('typescript/package.json').version, '5.9.3');
