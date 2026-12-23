# migration_pack_tsdown_1_cjs_default

Keep the default property on CommonJS exports and declarations before and after migration.

## `vpt write-file src/index.ts 'export default 42;'`


## `vpt write-file vite.config.ts 'export default { pack: { entry: '\''src/index.ts'\'', format: '\''cjs'\'', cjsDefault: false, dts: true } };'`


## `vp pack --logLevel warn`

```
VITE+ - The Unified Toolchain for the Web

warn: `cjsDefault` is deprecated. Use `outputOptions.exports: 'named'` and `dts.cjsDefault: false` instead.
ℹ Build start
```

## `node -e console.log(require('./dist/index.cjs').default)`

```
42
```

## `vpt print-file dist/index.d.cts`

```
declare const _default: number;
export { _default as default };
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
export default { pack: { deps: {
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, outputOptions: { exports: 'named' }, entry: 'src/index.ts', format: 'cjs',  dts: { cjsDefault: false } } };
```

## `vp pack --logLevel warn --fail-on-warn`

```
VITE+ - The Unified Toolchain for the Web

ℹ Build start
```

## `node -e console.log(require('./dist/index.cjs').default)`

```
42
```

## `vpt print-file dist/index.d.cts`

```
declare const _default: number;
export { _default as default };
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `vpt print-file vite.config.ts`

```
export default { pack: { deps: {
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, outputOptions: { exports: 'named' }, entry: 'src/index.ts', format: 'cjs',  dts: { cjsDefault: false } } };
```
