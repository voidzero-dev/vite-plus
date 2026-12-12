# migration_pack_tsdown_1

Migrate tsdown 1.0 aliases on an existing project and keep declaration-only output.

## `vpt write-file vite.config.ts 'export default { pack: { entry: '\''src/index.ts'\'', external: ['\''peer'\''], noExternal: ['\''inline'\''], dts: { emitDtsOnly: true, incremental: false, parallel: true } } };'`


## `vp pack`

```
VITE+ - The Unified Toolchain for the Web

ℹ entry: src/index.ts
ℹ tsconfig: tsconfig.json
warn: `external` is deprecated. Use `deps.neverBundle` instead.
warn: `noExternal` is deprecated. Use `deps.alwaysBundle` instead.
warn: `dts.emitDtsOnly` is deprecated. Use `dts.dtsOnly` instead.
warn: `dts.incremental: false` is deprecated. Omit it to inherit the tsconfig setting.
warn: `dts.parallel` is deprecated. Use `dts.tsc.parallel` instead.
ℹ Build start
ℹ dist/index.d.mts  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt list-dir dist`

```
index.d.mts
```

## `vpt rm -r dist`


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
export default { pack: { entry: 'src/index.ts',  deps: { neverBundle: ['peer'], alwaysBundle: ['inline'],
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, dts: { tsc: { parallel: true }, dtsOnly: true,   } } };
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
export default { pack: { entry: 'src/index.ts',  deps: { neverBundle: ['peer'], alwaysBundle: ['inline'],
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, dts: { tsc: { parallel: true }, dtsOnly: true,   } } };
```
