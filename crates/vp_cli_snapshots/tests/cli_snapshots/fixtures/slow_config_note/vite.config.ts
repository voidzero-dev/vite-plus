import { setTimeout } from 'node:timers/promises';

import { defineConfig } from 'vite-plus';

// Stands in for a slow plugin import. The spreads keep the blocks from being read statically.
await setTimeout(600);

const shared = {};

export default defineConfig({
  fmt: { ...shared, singleQuote: true },
  lint: { ...shared, rules: {} },
  pack: { ...shared, entry: 'src/index.js' },
  run: { ...shared, tasks: { lint: 'vp lint src', hello: 'vpt print hello' } },
});
