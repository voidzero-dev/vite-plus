import { defineConfig } from 'vite-plus';
import tsdownConfig from './tsdown.config.json' with { type: 'json' };

export default defineConfig({
  pack: tsdownConfig,
});
