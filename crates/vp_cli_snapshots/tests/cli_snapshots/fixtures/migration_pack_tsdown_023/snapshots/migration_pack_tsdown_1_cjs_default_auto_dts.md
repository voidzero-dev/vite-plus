# migration_pack_tsdown_1_cjs_default_auto_dts

Leave automatic declaration detection intact when migrating CommonJS defaults.

## `vpt write-file vite.config.ts 'export default { pack: { entry: '\''src/index.ts'\'', format: '\''cjs'\'', cjsDefault: false } };'`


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
! Warnings:
  - vite.config.ts: Review the top-level cjsDefault option. Remove cjsDefault: true. For cjsDefault: false, set outputOptions.exports to 'named'. Set dts.cjsDefault to false only if declarations are enabled.
```

## `vpt print-file vite.config.ts`

```
export default { pack: { deps: {
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true }, entry: 'src/index.ts', format: 'cjs', cjsDefault: false } };
```
