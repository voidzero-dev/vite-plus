import { cpSync, readdirSync } from 'node:fs';
import path from 'node:path';

// Make `checkout-2` a second checkout of this workspace at another path.
const target = 'checkout-2';
if (process.argv[2] === 'sources') {
  // Both checkouts install without a lockfile, so pnpm links the same `node_modules/.bin`
  // entries, which Vite Task tracks as inputs on Windows. An install from the lockfile
  // links fewer bins.
  const skip = new Set(['node_modules', 'dist', 'pnpm-lock.yaml', target]);
  const filter = (source) => !skip.has(path.basename(source));
  for (const entry of readdirSync('.').filter((entry) => !skip.has(entry))) {
    cpSync(entry, path.join(target, entry), { recursive: true, filter });
  }
} else {
  // Vite Task keeps its cache in the workspace's node_modules, as a CI cache restores it.
  const cache = path.join('node_modules', '.vite', 'task-cache');
  cpSync(cache, path.join(target, cache), { recursive: true });
}
