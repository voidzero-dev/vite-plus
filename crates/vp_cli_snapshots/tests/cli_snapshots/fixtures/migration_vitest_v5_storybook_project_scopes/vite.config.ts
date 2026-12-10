import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { storybookTest as stories } from '@storybook/addon-vitest/vitest-plugin';
const dirname = path.dirname(fileURLToPath(import.meta.url));
export default { test: { projects: [
  { extends: true, test: { name: 'integration', environment: 'jsdom', include: ['src/**/*.test.tsx'], setupFiles: ['./setup.ts'] } },
  { extends: true, plugins: [stories({ configDir: path.join(dirname, '.storybook-test') })], test: { name: 'component-browser', browser: { enabled: true } } },
] } };
