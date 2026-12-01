import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const project = createRequire(import.meta.url);
const cli = createRequire(project.resolve('vite-plus/package.json'));
const library = createRequire(project.resolve('library/package.json'));
const runner = createRequire(project.resolve('vitest'));

assert.equal(project('./package.json').devDependencies.vite, undefined);
assert.equal(library.resolve('vitest'), cli.resolve('vitest'));
assert.equal(project.resolve('vitest'), cli.resolve('vitest'));
assert.equal(runner.resolve('vite/package.json'), cli.resolve('vite/package.json'));
assert.equal(cli('vite/package.json').name, '@voidzero-dev/vite-plus-core');
const instances = readdirSync('node_modules/.pnpm').filter((entry) => entry.startsWith('vitest@'));
assert.equal(instances.length, 1);
console.log('One Vitest instance uses the bundled Vite without a direct Vite dependency');
