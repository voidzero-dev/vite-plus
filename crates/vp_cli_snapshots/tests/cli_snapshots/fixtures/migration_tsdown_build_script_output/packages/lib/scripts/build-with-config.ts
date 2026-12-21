import { build } from 'tsdown';

await build({ outDir: 'dist-with-config', skipNodeModulesBundle: true });
