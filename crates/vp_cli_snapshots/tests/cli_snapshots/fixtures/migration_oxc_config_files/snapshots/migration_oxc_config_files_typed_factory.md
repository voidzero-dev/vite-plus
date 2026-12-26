# migration_oxc_config_files_typed_factory

The function of a preset always returns `fmt`, and it returns `lint` and `staged` only in CI. Its types require all keys, so a default block before the spread fails the type check.

## `vpt rm oxfmt.config.ts oxlint.config.ts`


## `vpt write-file preset/package.json '{ "name": "@app/config", "version": "1.0.0", "type": "module", "exports": { "types": "./index.d.ts", "default": "./index.js" } }
'`


## `vpt write-file preset/index.js 'const ci = { lint: {}, staged: { '\''*.ts'\'': '\''vp check'\'' } }
export default () => ({ ...(process.env.CI ? ci : {}), fmt: { semi: false, singleQuote: true } })
'`


## `vpt write-file preset/index.d.ts 'export default function shared(): { fmt: { semi: boolean; singleQuote: boolean }; lint: {}; staged: Record<string, string> }
'`


## `vpt json-edit package.json scripts {}`


## `vpt json-edit package.json devDependencies '{ "@app/config": "link:./preset", "vite": "latest" }'`


## `vpt write-file vite.config.ts 'import shared from '\''@app/config'\''
import { defineConfig } from '\''vite'\''

export default defineConfig(() => ({ ...shared(), server: { port: 3000 } }))
'`


## `git init`


## `vp migrate --full --no-interactive --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 file had imports rewritten
! Warnings:
  - Skipped the default lint config because another object in vite.config.ts can also set it. If that object does not set it, add `lint: {"options":{"typeAware":true,"typeCheck":true}}` after it.
  - Skipped the pre-commit hook because another object in vite.config.ts can also set the staged config. If that object does not set it, add `staged: {"*":"vp check --fix"}` after it. If it does, add its value there, such as `staged: shared.staged`. Then run `vp migrate --hooks`.
```

## `vpt print-file vite.config.ts`

```
import shared from '@app/config'
import { defineConfig } from 'vite-plus'

export default defineConfig(() => ({ ...shared(), server: { port: 3000 } }))
```

## `vpt stat-file .vite-hooks/pre-commit --assert missing`

```
.vite-hooks/pre-commit: missing
```

## `vp lint --type-aware --type-check vite.config.ts`

```
VITE+ - The Unified Toolchain for the Web

Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vpt replace-file-content vite.config.ts ...shared(), '...shared(), staged: { '\''*'\'': '\''vp check --fix'\'' },'`


## `vp migrate --hooks --no-interactive --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• Git hooks configured
```

## `vpt stat-file .vite-hooks/pre-commit --assert file`

```
.vite-hooks/pre-commit: file
```
