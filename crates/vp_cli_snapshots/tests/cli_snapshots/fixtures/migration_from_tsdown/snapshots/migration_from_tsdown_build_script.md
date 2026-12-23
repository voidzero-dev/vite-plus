# migration_from_tsdown_build_script

Warn about an option in a build() script that the tsdown in Vite+ ignores.

## `vpt rm tsdown.config.ts`


## `vpt json-edit package.json packageManager pnpm@10.18.0`


## `vpt write-file build.ts 'import { build } from '\''tsdown'\'';

await build({ entry: '\''src/index.ts'\'', skipNodeModulesBundle: true });
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 1 file had imports rewritten
! Warnings:
  - build.ts: Vite+ ignores skipNodeModulesBundle, so packages from node_modules can end up in the output. Set deps.neverBundle and deps.resolveDepSubpath to true instead. External names, workspace packages, and path aliases need changes too: https://viteplus.dev/guide/migrate-rules#replace-skipnodemodulesbundle-by-hand
```

## `vpt print-file build.ts`

```
import { build } from 'vite-plus/pack';

await build({ entry: 'src/index.ts', skipNodeModulesBundle: true });
```

## `vp migrate --no-interactive`

should warn again without updating the project again

```
VITE+ - The Unified Toolchain for the Web

▲ build.ts: Vite+ ignores skipNodeModulesBundle, so packages from node_modules can end up in the output. Set deps.neverBundle and deps.resolveDepSubpath to true instead. External names, workspace packages, and path aliases need changes too: https://viteplus.dev/guide/migrate-rules#replace-skipnodemodulesbundle-by-hand
This project is already using Vite+! Happy coding!
```
