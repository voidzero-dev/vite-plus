import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';

const project = createRequire(import.meta.url);
const vitePlus = createRequire(realpathSync(project.resolve('vite-plus/package.json')));
const copies = [project, vitePlus].map((require) => require.resolve('vitest/package.json'));
const [projectVersion, vitePlusVersion] = copies.map((file) => project(file).version);

assert.notEqual(realpathSync(copies[0]), realpathSync(copies[1]));
console.log(
  `The project and Vite+ have separate copies of ${projectVersion === vitePlusVersion ? 'the same Vitest version' : 'different Vitest versions'}`,
);
