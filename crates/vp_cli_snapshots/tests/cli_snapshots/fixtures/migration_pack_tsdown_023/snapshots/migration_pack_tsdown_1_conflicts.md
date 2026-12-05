# migration_pack_tsdown_1_conflicts

Warn about conflicting dependency and declaration options and preserve dynamic incremental settings.

## `vpt cp tsdown-1-conflicts.config.txt vite.config.ts`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  0.2.0 → <version>
    vite             → <version>
• Package manager settings configured
! Warnings:
  - vite.config.ts: Some pack options removed in tsdown 1.0 could not be migrated safely. Review the dependency and declaration options in this config. See https://github.com/rolldown/tsdown/issues/1153
```

## `vpt print-file vite.config.ts`

```
const useCache = process.env.CACHE === '1';

export default {
  pack: {
    external: ['old'],
    deps: { neverBundle: ['new'], resolveDepSubpath: false },
    dts: {
      dtsInput: true,
      emitDtsOnly: false,
      incremental: useCache,
      parallel: true,
      tsc: { parallel: false },
    },
  },
};
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite   → <version>
! Warnings:
  - vite.config.ts: Some pack options removed in tsdown 1.0 could not be migrated safely. Review the dependency and declaration options in this config. See https://github.com/rolldown/tsdown/issues/1153
```

## `vpt print-file vite.config.ts`

```
const useCache = process.env.CACHE === '1';

export default {
  pack: {
    external: ['old'],
    deps: { neverBundle: ['new'], resolveDepSubpath: false },
    dts: {
      dtsInput: true,
      emitDtsOnly: false,
      incremental: useCache,
      parallel: true,
      tsc: { parallel: false },
    },
  },
};
```
