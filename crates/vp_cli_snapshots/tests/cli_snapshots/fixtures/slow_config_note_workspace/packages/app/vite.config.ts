import { setTimeout } from 'node:timers/promises';

import { defineConfig } from 'vite-plus';

await setTimeout(600);

const shared = {};

export default defineConfig({
  fmt: { ...shared, singleQuote: true },
  lint: { ...shared, rules: {} },
});
