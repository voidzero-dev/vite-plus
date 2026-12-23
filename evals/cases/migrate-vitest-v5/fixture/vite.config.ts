import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: '/portal/',
  build: { sourcemap: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/main.ts'],
      thresholds: {
        perFile: true,
        lines: 80,
        'src/strict.ts': { lines: 100 },
      },
    },
  },
});
