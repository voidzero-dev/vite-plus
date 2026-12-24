# migration_pack_tsdown_1_callback

Migrate the options returned by a pack callback before building with strict warnings.

## `vpt write-file vite.config.ts 'export default { pack: async () => ({ entry: '\''src/index.ts'\'', external: ['\''peer'\''], noExternal: ['\''inline'\''], dts: { emitDtsOnly: true, parallel: true } }) };'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  0.2.0 → <version>
    vite             → <version>
• 1 file had imports rewritten
• Package manager settings configured
```

## `vpt print-file vite.config.ts`

```
export default { pack: async () => ({ entry: 'src/index.ts',  deps: { neverBundle: ['peer'], alwaysBundle: ['inline'],
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, dts: { tsc: { parallel: true }, dtsOnly: true,  } }) };
```

## `vp pack --fail-on-warn`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
ℹ Build start
ℹ dist/index.d.mts  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt list-dir dist`

```
index.d.mts
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `vpt print-file vite.config.ts`

```
export default { pack: async () => ({ entry: 'src/index.ts',  deps: { neverBundle: ['peer'], alwaysBundle: ['inline'],
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, dts: { tsc: { parallel: true }, dtsOnly: true,  } }) };
```
