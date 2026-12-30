# migration_prettier_lint_staged_config_syntax_error

Oxfmt does not support `.wxs` files, so the rule must stay on Prettier to check them

## `git init`


## `vpt write-file .gitignore node_modules`


## `vpt write-file .prettierrc.json '{ "semi": true }'`


## `vpt write-file packages/app/.lintstagedrc.json '{ "*.{ts,wxs}": "prettier --write", "*.json": "prettier --write" }'`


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
• Prettier migrated to Oxfmt
• Package manager settings configured
! Warnings:
  - Kept prettier and its config for packages/app/.lintstagedrc.json "*.{ts,wxs}", because vp fmt does not support *.wxs files.
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file packages/app/.lintstagedrc.json`

```
{"*.{ts,wxs}":"prettier --write","*.json":"vp fmt --no-error-on-unmatched-pattern"}
```

## `vpt write-file packages/app/col.wxs 'var a = ;
'`


## `git add packages/app/col.wxs`


## `vp exec lint-staged --quiet`

the hook rejects the invalid file

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

[error] packages/app/col.wxs: SyntaxError: Unexpected token (1:9)
[error] > 1 | var a = ;
[error]     |         ^
[error]   2 |
```
