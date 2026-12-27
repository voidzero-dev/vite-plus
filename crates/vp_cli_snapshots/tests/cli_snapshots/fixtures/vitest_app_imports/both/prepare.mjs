import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Before the installation, vite-plus is the checkout, which has Playwright and its browser.
const require = createRequire(import.meta.resolve('vite-plus/package.json'));
writeFileSync('playwright.json', JSON.stringify(require.resolve('playwright')));

const [vitest = require('vitest/package.json').version] = process.argv.slice(2);
writeFileSync(
  'package.json',
  JSON.stringify({
    name: 'vitest-app-imports-both',
    private: true,
    type: 'module',
    packageManager: 'pnpm@11.24.0',
    devDependencies: { 'vite-plus': 'latest', vitest },
  }),
);
