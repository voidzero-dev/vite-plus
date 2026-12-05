import { createRequire } from 'node:module';
import path from 'node:path';

// pnpm installs one vite-plus instance for each TypeScript peer version, and
// the declaration plugin in each instance's core loads that instance's compiler.
function compiler(dir) {
  const manifest = createRequire(path.join(dir, 'package.json')).resolve('vite-plus/package.json');
  const core = createRequire(manifest).resolve('vite/package.json');
  return createRequire(core)('typescript/package.json').version;
}

console.log(`Root compiler: typescript@${compiler(process.cwd())}`);
console.log(`Package compiler: typescript@${compiler(path.join(process.cwd(), 'packages', 'model'))}`);
