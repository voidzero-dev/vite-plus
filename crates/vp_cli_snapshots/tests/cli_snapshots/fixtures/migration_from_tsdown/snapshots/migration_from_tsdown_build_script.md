# migration_from_tsdown_build_script

Warn about an option in a build() script that the tsdown in Vite+ ignores.

## `vpt rm tsdown.config.ts`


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
  - build.ts: Vite+ ignores skipNodeModulesBundle, so packages from node_modules can end up in the output. Set deps.neverBundle to true instead, move names from external or deps.neverBundle to inputOptions.external, and list workspace packages to bundle in deps.alwaysBundle. See https://viteplus.dev/guide/migrate-rules#pack-configuration
```

## `vpt print-file build.ts`

```
import { build } from 'vite-plus/pack';

await build({ entry: 'src/index.ts', skipNodeModulesBundle: true });
```
