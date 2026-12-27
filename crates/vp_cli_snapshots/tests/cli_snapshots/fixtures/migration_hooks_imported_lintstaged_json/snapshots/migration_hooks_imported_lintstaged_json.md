# migration_hooks_imported_lintstaged_json

Adding hooks keeps the lint-staged JSON that vite.config.ts imports.

## `git init`


## `git add .lintstagedrc.json`


## `vp migrate --no-interactive --hooks --no-agent`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
• Kept .lintstagedrc.json because vite.config.ts imports it, and `vp staged` uses the copy in `staged`.
• Git hooks configured
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt stat-file .lintstagedrc.json --assert file`

```
.lintstagedrc.json: file
```

## `vpt print-file .vite-hooks/pre-commit`

```
vp staged
```

## `vp build`

```
VITE+ - The Unified Toolchain for the Web

✓ 2 modules transformed.
computing gzip size...
dist/index.html  <size> kB │ gzip: <size> kB

✓ built in <duration>
```
