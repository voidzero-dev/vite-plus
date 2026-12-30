# migration_prettier_lint_staged_config_options

The rule of the package has `--no-semi`, but the root config has `semi: true`

## `git init`


## `vpt write-file .gitignore node_modules`


## `vpt write-file .prettierrc.json '{ "semi": true }'`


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
  - Kept prettier and its config for packages/app/.lintstagedrc.json "*.ts", because vp fmt has no --no-semi, and the fmt settings differ from it.
→ Manual follow-up:
  - Run `vp check --fix --no-fmt` for new lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file packages/app/.lintstagedrc.json`

```
{
  "*.ts": "prettier --write --no-semi"
}
```

## `vpt write-file packages/app/index.ts 'export const changed =   1
'`


## `git add packages/app/index.ts`


## `vp exec lint-staged --quiet`

the command of the Husky hook

```
VITE+ - The Unified Toolchain for the Web
```

## `git show :packages/app/index.ts`

the staged code has no semicolon

```
export const changed = 1
```
