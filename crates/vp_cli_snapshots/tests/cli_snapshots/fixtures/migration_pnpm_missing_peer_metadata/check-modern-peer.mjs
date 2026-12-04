import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const project = createRequire(import.meta.url);
const cli = createRequire(project.resolve('vite-plus/package.json'));
const library = createRequire(project.resolve('library/package.json'));
const vitestPath = cli.resolve('vitest');
const vitest = createRequire(vitestPath);

assert.equal(project('./package.json').devDependencies.vite, undefined);
assert.equal(project.resolve('vitest'), vitestPath);
assert.equal(library.resolve('vitest'), vitestPath);
assert.equal(vitest.resolve('vite/package.json'), cli.resolve('vite/package.json'));
assert.equal(cli('vite/package.json').name, '@voidzero-dev/vite-plus-core');
const instances = readdirSync('node_modules/.pnpm').filter((entry) => entry.startsWith('vitest@'));
assert.equal(instances.length, 1);
console.log('One Vitest instance uses the bundled Vite without a direct Vite dependency');
