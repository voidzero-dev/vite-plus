import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// pnpm installs one vite-plus instance for each TypeScript peer version, and
// the declaration plugin in each instance's core loads that instance's compiler.
function installation(dir) {
  const manifest = createRequire(path.join(dir, 'package.json')).resolve('vite-plus/package.json');
  const vitePlus = realpathSync(path.dirname(manifest));
  const core = createRequire(path.join(vitePlus, 'package.json')).resolve('vite/package.json');
  const { version } = createRequire(core)('typescript/package.json');
  return { vitePlus, typescript: version };
}

const root = installation(process.cwd());
const model = installation(path.join(process.cwd(), 'packages', 'model'));
console.log(`Root compiler: typescript@${root.typescript}`);
console.log(`Package compiler: typescript@${model.typescript}`);
assert.notEqual(model.vitePlus, root.vitePlus, 'The package must have its own vite-plus instance');
