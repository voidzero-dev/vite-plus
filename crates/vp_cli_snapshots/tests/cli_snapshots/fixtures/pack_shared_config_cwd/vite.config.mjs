import { defineConfig, normalizePath } from 'vite-plus';

export default defineConfig(() => {
  console.log(`config cwd: ${normalizePath(process.cwd())}`);
  return {
    root: 'configured-root',
    plugins: [
      {
        name: 'replace-pack-options',
        config(config) {
          config.pack.outDir = 'unexpected';
        },
      },
    ],
    pack: {
      entry: ['src/index.js'],
      outDir: 'dist',
      dts: false,
      format: 'esm',
    },
  };
});
