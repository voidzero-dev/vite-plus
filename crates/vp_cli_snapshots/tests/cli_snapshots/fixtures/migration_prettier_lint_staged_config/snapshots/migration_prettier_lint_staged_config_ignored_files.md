# migration_prettier_lint_staged_config_ignored_files

Prettier passes if it ignores all staged files

## `git init`


## `vpt write-file .gitignore node_modules`


## `vpt write-file .prettierrc.json '{ "semi": false }'`


## `vpt write-file .prettierignore packages/app/index.ts`


## `vp migrate --full --no-interactive --no-agent`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
▲ ⚠ Detected Husky — leaving its hooks, configuration, and dependencies unchanged. Migrate Husky manually before enabling Vite+ hooks.
● Prettier configuration detected. Auto-migrating to Oxfmt...
● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• 1 config update applied
• Prettier migrated to Oxfmt
• Package manager settings configured
! Warnings:
  - .prettierignore found — Oxfmt supports .prettierignore, but using the `ignorePatterns` option is recommended.
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file packages/app/.lintstagedrc.json`

```
{
  "*.ts": "vp fmt --no-error-on-unmatched-pattern"
}
```

## `vpt write-file packages/app/index.ts 'export const changed =   1
'`


## `git add packages/app/index.ts`


## `vp exec lint-staged --quiet`

the hook passes, also without `--ignore-unknown`

```
VITE+ - The Unified Toolchain for the Web
```
