import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const project = createRequire(import.meta.url);
const cli = createRequire(project.resolve('vite-plus/package.json'));
const vitestPath = cli.resolve('vitest');
const vitest = createRequire(vitestPath);

assert.equal(project('./package.json').devDependencies.vite, undefined);
assert.equal(project.resolve('vitest'), vitestPath);
assert.equal(vitest.resolve('vite/package.json'), cli.resolve('vite/package.json'));
assert.equal(cli('vite/package.json').name, '@voidzero-dev/vite-plus-core');
console.log('The project and Vite+ share Vitest and Vite+ core');
