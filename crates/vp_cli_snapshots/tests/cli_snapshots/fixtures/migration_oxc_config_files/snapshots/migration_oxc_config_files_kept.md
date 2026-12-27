# migration_oxc_config_files_kept

`tsconfig.node.json` checks `vite.config.ts` and does not allow the `.ts` import in `oxlint.config.ts`, so migration leaves that config alone. The lint-staged command stays without hook setup, so `oxfmt` stays too.

## `vpt write-file rules.ts 'export default { '\''no-console'\'': '\''error'\'' } as const
'`


## `vpt write-file oxlint.config.ts 'import { defineConfig } from '\''oxlint'\''

import rules from '\''./rules.ts'\''

export default defineConfig({ rules })
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite'\''

export default defineConfig({})
'`


## `vpt write-file tsconfig.node.json '{ "compilerOptions": { "composite": true, "noEmit": true }, "include": ["vite.config.ts"] }
'`


## `vpt json-edit package.json lint-staged '{ "*.ts": "oxfmt" }'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
! Warnings:
  - `vp lint` does not read oxlint.config.ts. If vite.config.ts imported it, the TypeScript project tsconfig.node.json would report TS5097: it does not allow the import of './rules.ts'. Change that project, then import the file in vite.config.ts as the lint config. Then run `vp migrate` again. Until then, each `oxlint` command and the dependency stay.
  - Kept oxlint because a command selects oxlint.config.ts. `vp lint -c` accepts only a Vite config or a JSON config. Import the file as the `lint` config of a Vite config, select that Vite config in the command, then run `vp migrate` again.
```

## `vpt print-file package.json vite.config.ts oxlint.config.ts tsconfig.node.json`

```
{
  "devDependencies": {
    "oxfmt": "latest",
    "oxlint": "latest",
    "vite-plus": "catalog:"
  },
  "lint-staged": {
    "*.ts": "oxfmt"
  },
  "name": "migration-oxc-config-files",
  "packageManager": "pnpm@12.11.2",
  "private": true,
  "scripts": {
    "format": "vp fmt --config vite.config.ts --check src",
    "lint": "oxlint -c oxlint.config.ts src"
  },
  "type": "module"
}
import oxfmtConfig from './oxfmt.config.js';
import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: oxfmtConfig,
})
import { defineConfig } from 'oxlint'

import rules from './rules.ts'

export default defineConfig({ rules })
{
  "compilerOptions": {
    "composite": true,
    "noEmit": true
  },
  "include": [
    "vite.config.ts",
    "oxfmt.config.ts"
  ]
}
```
