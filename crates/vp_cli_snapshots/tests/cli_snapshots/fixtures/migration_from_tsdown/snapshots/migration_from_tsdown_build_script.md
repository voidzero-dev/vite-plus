# migration_from_tsdown_build_script

Upgrade removed tsdown options in a build() script and preserve the result on a second migration.

## `vpt rm tsdown.config.ts`


## `vpt json-edit package.json scripts.build 'node scripts/build.ts'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 1 file had imports rewritten
```

## `vpt print-file scripts/build.ts`

```
import { build } from 'vite-plus/pack';

await build({
  entry: 'src/index.ts',
  format: ['esm'],
  dts: { generator: 'tsgo' },
  deps: { neverBundle: true,
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true },
  inputOptions: { external: ['cloudflare:workers'] },
});
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
This project is already using Vite+! Happy coding!
```

## `vpt print-file scripts/build.ts`

```
import { build } from 'vite-plus/pack';

await build({
  entry: 'src/index.ts',
  format: ['esm'],
  dts: { generator: 'tsgo' },
  deps: { neverBundle: true,
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true },
  inputOptions: { external: ['cloudflare:workers'] },
});
```
