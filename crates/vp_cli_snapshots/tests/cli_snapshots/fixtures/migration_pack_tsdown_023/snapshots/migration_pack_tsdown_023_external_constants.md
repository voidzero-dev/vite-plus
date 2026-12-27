# migration_pack_tsdown_023_external_constants

Migrate constant external references with both skip forms without a manual-migration warning.

## `vpt cp external-constants.config.txt vite.config.ts`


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
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

```
const externalOptions = ['foo'];

export default {
  pack: [
    { inputOptions: { external: externalOptions }, deps: { neverBundle: true,
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true }, unbundle: true, dts: { generator: 'tsgo' } },
    { inputOptions: { external: externalOptions }, deps: {
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true, neverBundle: true }, unbundle: true },
  ],
};
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `vpt print-file vite.config.ts`

```
const externalOptions = ['foo'];

export default {
  pack: [
    { inputOptions: { external: externalOptions }, deps: { neverBundle: true,
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true }, unbundle: true, dts: { generator: 'tsgo' } },
    { inputOptions: { external: externalOptions }, deps: {
        // tsdown <0.23 compatibility: resolve external dependency subpaths.
        // Remove to preserve subpath imports as written (the new default).
        // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
        resolveDepSubpath: true, neverBundle: true }, unbundle: true },
  ],
};
```
