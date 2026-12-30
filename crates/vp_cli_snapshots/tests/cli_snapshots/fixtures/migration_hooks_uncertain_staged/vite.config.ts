import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: process.env.CHECK_STAGED ? { '*': 'vp check --fix' } : undefined,
});
