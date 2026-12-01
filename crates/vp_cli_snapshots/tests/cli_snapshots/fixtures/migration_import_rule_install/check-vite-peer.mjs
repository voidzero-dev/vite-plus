import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const project = createRequire(import.meta.url);
const cli = createRequire(project.resolve('vite-plus/package.json'));
const runner = createRequire(project.resolve('vitest'));
const core = cli.resolve('vite/package.json');

assert.equal(project('./package.json').devDependencies.vite, undefined);
assert.equal(cli('vite/package.json').name, '@voidzero-dev/vite-plus-core');
assert.equal(runner.resolve('vite/package.json'), core);
assert.equal(project.resolve('vitest'), cli.resolve('vitest'));
console.log('The project and Vite+ share Vitest and Vite+ core');
