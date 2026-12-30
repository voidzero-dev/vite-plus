# migration_from_tsdown_015

Keep the .js file names of tsdown 0.15 and preserve the result on a second migration.

## `vpt json-edit package.json devDependencies.tsdown 0.15.12`


## `vpt write-file node_modules/tsdown/package.json '{"name":"tsdown","version":"0.15.12"}'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied, 1 file had imports rewritten
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file tsdown.config.ts`

```
import { defineConfig } from 'vite-plus/pack';

export default defineConfig({
  // tsdown <0.16 compatibility: keep the `.js` file names.
  // Remove to emit `.mjs` and `.cjs`, and update the paths in package.json.
  // https://tsdown.dev/reference/api/Interface.UserConfig#fixedextension
  fixedExtension: false,
  entry: 'src/index.ts',
  outDir: 'dist',
  format: ['esm', 'cjs'],
  dts: true,
  unbundle: true,
  copy: 'public',
  deps: {
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true, onlyBundle: false },
});
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```

## `vpt print-file tsdown.config.ts`

```
import { defineConfig } from 'vite-plus/pack';

export default defineConfig({
  // tsdown <0.16 compatibility: keep the `.js` file names.
  // Remove to emit `.mjs` and `.cjs`, and update the paths in package.json.
  // https://tsdown.dev/reference/api/Interface.UserConfig#fixedextension
  fixedExtension: false,
  entry: 'src/index.ts',
  outDir: 'dist',
  format: ['esm', 'cjs'],
  dts: true,
  unbundle: true,
  copy: 'public',
  deps: {
    // tsdown <0.23 compatibility: resolve external dependency subpaths.
    // Remove to preserve subpath imports as written (the new default).
    // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
    resolveDepSubpath: true, onlyBundle: false },
});
```
