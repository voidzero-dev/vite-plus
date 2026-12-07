import { writeFileSync } from 'node:fs';

import { BuildEnvironment, defineConfig, isRunnableDevEnvironment } from 'vite-plus';

// These Vite classes come from this package's vite-plus instance. A command that
// starts another instance's Vite gives the plugin environments of other classes.
export default defineConfig({
  plugins: [
    {
      name: 'check-vite-instance',
      configureServer(server) {
        const ssr = isRunnableDevEnvironment(server.environments.ssr);
        console.log(`Server uses this package's Vite: ${ssr}`);
      },
      buildStart() {
        if (this.environment.mode === 'build') {
          const build = this.environment instanceof BuildEnvironment;
          console.log(`Build uses this package's Vite: ${build}`);
          writeFileSync('node-major.txt', `node ${process.versions.node.split('.')[0]}`);
        }
      },
    },
  ],
  pack: {
    entry: ['src/index.ts'],
    dts: { generator: 'tsgo' },
    // A cached task's stdout and stderr reach Vite Task through separate pipes, so
    // this warning on stderr can land between any two lines of stdout. Dropping it
    // keeps the output in one stream; "Emit types with TypeScript Go" still shows
    // that this package's TypeScript ran.
    suppressWarnings: 'TypeScript Go is experimental',
  },
});
