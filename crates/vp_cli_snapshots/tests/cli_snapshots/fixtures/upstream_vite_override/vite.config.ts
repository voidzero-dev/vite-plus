import { esmExternalRequirePlugin, version } from 'vite';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts'],
    outDir: 'packed',
    dts: true,
    // Rolldown accepts its built-in plugins only from the same Rolldown.
    plugins: [esmExternalRequirePlugin({ external: ['react'] })],
  },
  plugins: [
    {
      name: 'print-vite-version',
      apply: 'build',
      buildStart() {
        console.log(`Build runs upstream Vite ${version}: ${this.meta.viteVersion === version}`);
      },
    },
  ],
  run: {
    tasks: {
      'nested-build': { command: 'node run-command.mjs vp build --logLevel error' },
      'nested-run': { command: 'node run-command.mjs vp run nested-build' },
    },
  },
});
