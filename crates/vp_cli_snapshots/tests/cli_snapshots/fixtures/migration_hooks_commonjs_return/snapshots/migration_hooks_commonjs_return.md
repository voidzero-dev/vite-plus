# migration_hooks_commonjs_return

Adding hooks succeeds with a top-level return in vite.config.cjs.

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
• Git hooks configured
• Package manager settings configured
! Warnings:
  - Vitest v5: 2 review items

vite.config.cjs
  1:1 REVIEW [source-parse] Review this config: Error: A 'return' statement can only be used within a function body.
    Docs: https://viteplus.dev/guide/vitest-v5#resolve-migration-findings
  1:1 REVIEW [source-parse] Parse and review this file before migration: A 'return' statement can only be used within a function body.
    Docs: https://viteplus.dev/guide/vitest-v5#resolve-migration-findings
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file .vite-hooks/pre-commit`

```
vp staged
```
