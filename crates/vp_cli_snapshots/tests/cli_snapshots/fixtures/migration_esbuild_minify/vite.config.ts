import { defineConfig } from 'vite';

export default defineConfig({
  esbuild: {
    drop: ['console'],
  },
  build: {
    // Vite 7 installs esbuild, so this config builds before the migration.
    minify: 'esbuild',
    cssMinify: 'esbuild',
  },
});
