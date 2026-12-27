import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    plugins: ['eslint'],
    jsPlugins: ['eslint-plugin-acme'],
    rules: {
      'acme/no-bar': 'error',
    },
  },
});
