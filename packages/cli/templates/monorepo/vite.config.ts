import cloudflare from '@cloudflare/oxlint-config/vite-plus';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, '**/worker-configuration.d.ts'],
    options: { typeCheck: true },
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    rules: {
      'no-console': ['error', { allow: ['error'] }],
      'react/jsx-no-target-blank': 'off',
      'typescript/no-non-null-assertion': 'off',
      'vite-plus/prefer-vite-plus-imports': 'error',
    },
    overrides: [
      { files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'], env: { svelte: true } },
      { files: ['**/*.vue'], env: { vue: true } },
    ],
  },
  run: {
    cache: true,
  },
});
