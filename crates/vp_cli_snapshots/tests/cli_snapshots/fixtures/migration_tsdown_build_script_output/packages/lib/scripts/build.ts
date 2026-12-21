import { build } from 'tsdown';

await build({
  config: false,
  entry: 'index.ts',
  dts: { tsgo: true, eager: true },
  skipNodeModulesBundle: true,
});
