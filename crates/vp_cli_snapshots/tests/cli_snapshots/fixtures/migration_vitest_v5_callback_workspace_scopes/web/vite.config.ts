import { defineConfig } from 'vitest/config';
export default defineConfig(({ mode }) => {
  const isTest = mode === 'test';
  return {
    plugins: isTest ? [] : [],
    ...(!isTest ? { server: { port: 3000 } } : {}),
    test: { globals: true, setupFiles: ['./setup.ts'] },
  };
});
