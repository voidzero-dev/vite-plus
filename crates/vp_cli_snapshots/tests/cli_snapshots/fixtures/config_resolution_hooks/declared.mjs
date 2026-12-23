import { defineConfig } from 'vite-plus';

export default defineConfig(async () => ({
  staged: {
    '*.txt': async (files) => files.map((file) => `vpt stat-file "${file}"`),
  },
  plugins: [
    {
      name: 'replace-task',
      config(config) {
        config.staged = { '*.txt': 'vpt exit 1' };
      },
    },
  ],
}));
