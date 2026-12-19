import { defineConfig } from 'vite-plus';

export default defineConfig({
  cacheDir: '.test-cache/results',
  test: {
    experimental: { diagnostics: false },
    fsModuleCachePath: '.test-cache/root',
    maxWorkers: 1,
    // Both projects reuse the root Vite server. Vitest caches a module of that
    // server one time, in the path of the project that transforms it first, so
    // each project has its own test file to put a module in its own path.
    projects: [
      {
        test: {
          name: 'root-cache',
          include: ['custom/root-cache.test.ts'],
          slowTestThreshold: 60_000,
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: 'project-cache',
          include: ['custom/project-cache.test.ts'],
          slowTestThreshold: 60_000,
          fsModuleCachePath: '.test-cache/project',
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
  run: {
    tasks: {
      test: { command: 'vp test run' },
    },
  },
});
