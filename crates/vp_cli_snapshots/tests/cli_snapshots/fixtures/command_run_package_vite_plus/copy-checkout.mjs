import { cpSync, readdirSync } from 'node:fs';
import path from 'node:path';

// Make `checkout-2` a second checkout of this workspace at another path. Both checkouts
// install without a lockfile, so pnpm links the same `node_modules/.bin` entries, which
// Vite Task tracks as inputs on Windows. An install from the lockfile links fewer bins.
const target = 'checkout-2';
const skip = new Set(['node_modules', 'dist', 'pnpm-lock.yaml', target]);
const filter = (source) => !skip.has(path.basename(source));
for (const entry of readdirSync('.').filter((entry) => !skip.has(entry))) {
  cpSync(entry, path.join(target, entry), { recursive: true, filter });
}
