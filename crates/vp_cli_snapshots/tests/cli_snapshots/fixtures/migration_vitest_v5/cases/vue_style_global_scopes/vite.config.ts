import { configDefaults, defineConfig } from 'vite-plus';
export default defineConfig({ test: { globals: true, setupFiles: 'scripts/setup.ts', onConsoleLog(log) { return !log.includes('quiet'); }, projects: [
  { extends: true, test: { name: 'unit', include: ['unit/*.test.ts'], exclude: [...configDefaults.exclude] } },
  ...(process.env.EXTRA ? [{ extends: true, test: { name: 'extra', include: ['extra/*.test.ts'] } }] : []),
] } });
