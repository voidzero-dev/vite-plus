# migration_pack_tsdown_1_formats

Preserve ESM and CJS output when migrating base options and ESM overrides together.

## `vpt cp tsdown-1-formats.config.txt vite.config.ts`


## `vp pack`


## `vpt list-dir dist`

```
index.cjs
index.d.cts
index.d.mts
index.mjs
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
export default {
  pack: {
    entry: 'src/index.ts',
    deps: { neverBundle: ['shared'],
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true },
    dts: { tsc: { parallel: false }, dtsOnly: true,  },
    format: {
      esm: {
        deps: { neverBundle: ['esm-only'] },
        dts: { tsc: { parallel: true }, dtsOnly: false,  },
      },
      cjs: {},
    },
  },
};
```

## `vp pack --fail-on-warn`


## `vpt list-dir dist`

```
index.cjs
index.d.cts
index.d.mts
index.mjs
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `vpt print-file vite.config.ts`

```
export default {
  pack: {
    entry: 'src/index.ts',
    deps: { neverBundle: ['shared'],
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true },
    dts: { tsc: { parallel: false }, dtsOnly: true,  },
    format: {
      esm: {
        deps: { neverBundle: ['esm-only'] },
        dts: { tsc: { parallel: true }, dtsOnly: false,  },
      },
      cjs: {},
    },
  },
};
```
