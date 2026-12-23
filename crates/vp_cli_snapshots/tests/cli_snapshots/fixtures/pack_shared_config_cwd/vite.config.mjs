import { defineConfig, normalizePath } from 'vite-plus';

export default defineConfig(() => {
  const cwd = normalizePath(process.cwd());
  console.log(`config cwd: ${cwd}`);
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
      outDir: cwd.endsWith('/packages/lib') ? 'dist' : 'unexpected',
      dts: false,
      format: 'esm',
    },
  };
});
