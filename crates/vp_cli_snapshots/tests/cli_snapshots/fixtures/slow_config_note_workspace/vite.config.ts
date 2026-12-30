import { setTimeout } from 'node:timers/promises';

import { defineConfig } from 'vite-plus';

// Stands in for a slow plugin import. Only `vp staged` evaluates this file.
await setTimeout(600);

const shared = {};

export default defineConfig({
  staged: { ...shared, '*.js': 'node --version' },
});
