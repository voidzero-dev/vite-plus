import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// pnpm installs one vite-plus instance for each TypeScript peer version.
function vitePlus(dir) {
  return path.dirname(
    realpathSync(createRequire(path.join(dir, 'package.json')).resolve('vite-plus/package.json')),
  );
}

const root = vitePlus(process.cwd());
const model = vitePlus(path.join(process.cwd(), 'packages', 'model'));
console.log(`The model package has its own vite-plus: ${root !== model}`);
