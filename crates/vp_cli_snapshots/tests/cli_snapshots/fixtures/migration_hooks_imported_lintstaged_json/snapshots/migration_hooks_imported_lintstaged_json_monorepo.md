# migration_hooks_imported_lintstaged_json_monorepo

First-time migration keeps the lint-staged JSON that the root Vite config imports.

## `git init`


## `git add .`


## `git commit --quiet -m Fixture`


## `vp migrate --no-interactive --hooks --no-agent`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied, 1 file had imports rewritten
• Kept .lintstagedrc.json because vite.config.ts imports it, and `vp staged` uses the copy in `staged`.
• Git hooks configured
```

## `vp build`

```
VITE+ - The Unified Toolchain for the Web

✓ 2 modules transformed.
computing gzip size...
dist/index.html  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt stat-file .lintstagedrc.json --assert file`

```
.lintstagedrc.json: file
```
