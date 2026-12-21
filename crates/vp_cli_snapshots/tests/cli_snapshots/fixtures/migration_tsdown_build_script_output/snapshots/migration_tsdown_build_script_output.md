# migration_tsdown_build_script_output

Migrated build() scripts still build. The first keeps bundling a workspace package, and TypeScript 6 emits its declarations. The second also loads a tsdown config with external, so migration only warns about it.

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 4 config updates applied, 3 files had imports rewritten
! Warnings:
  - packages/lib/scripts/build-with-config.ts: Cannot safely upgrade the options of a build() call, because the tsdown config that it also loads sets external, noExternal or neverBundle. Migrate both manually; apart from dts, the options of the call were left unchanged. See https://tsdown.dev/options/dependencies#migration-from-deprecated-options
→ Manual follow-up:
  - Please manually merge packages/lib/tsdown.config.ts into packages/lib/vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file packages/lib/scripts/build.ts`

```
import { build } from 'vite-plus/pack';

await build({
  config: false,
  entry: 'index.ts',
  dts: {  eager: true },
  deps: { alwaysBundle: ['@repo/shared'], neverBundle: true,
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true },
});
```

## `vpt print-file packages/lib/scripts/build-with-config.ts`

```
import { build } from 'vite-plus/pack';

await build({ outDir: 'dist-with-config', skipNodeModulesBundle: true });
```

## `vp install --ignore-scripts`


## `cd packages/lib && node scripts/build.ts`


## `cd packages/lib && vpt print-file dist/index.mjs dist/index.d.mts`

```
import colors from "picocolors";
// ../shared/index.ts
const shared = "bundled";
export { colors, shared };
import colors from "picocolors";
export declare const shared: string;
export { colors };
```

## `cd packages/lib && node scripts/build-with-config.ts`


## `cd packages/lib && vpt list-dir dist-with-config`

```
index.mjs
```
