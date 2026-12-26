import { defineConfig } from 'oxlint';

export default defineConfig({
  // Use the logger instead.
  rules: { 'no-console': 'error' },
});
