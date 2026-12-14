# migration_hooks_unimported_lintstaged_json

First-time migration inlines and removes unimported lint-staged JSON.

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

## `vpt stat-file .lintstagedrc.json --assert missing`

```
.lintstagedrc.json: missing
```
