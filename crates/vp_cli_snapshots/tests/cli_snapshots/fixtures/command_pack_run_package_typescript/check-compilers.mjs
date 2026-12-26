import { createRequire } from 'node:module';
import path from 'node:path';

// pnpm installs one vite-plus instance for each TypeScript peer version, and
// the bundled declaration plugin in each instance loads that instance's compiler.
function compiler(dir) {
  const manifest = createRequire(path.join(dir, 'package.json')).resolve('vite-plus/package.json');
  return createRequire(manifest)('typescript/package.json').version;
}

console.log(`Root compiler: typescript@${compiler(process.cwd())}`);
console.log(`Package compiler: typescript@${compiler(path.join(process.cwd(), 'packages', 'model'))}`);
