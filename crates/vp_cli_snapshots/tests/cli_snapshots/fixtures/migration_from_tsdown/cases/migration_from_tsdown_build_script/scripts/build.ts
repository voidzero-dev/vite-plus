import { build } from 'tsdown';

await build({
  entry: 'src/index.ts',
  format: ['esm'],
  dts: { tsgo: true },
  skipNodeModulesBundle: true,
  external: ['cloudflare:workers'],
});
