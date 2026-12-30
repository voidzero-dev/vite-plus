# migration_prettier_lint_staged_config_full

## `git init`


## `vpt write-file .prettierrc.json '{ "semi": false }'`


## `vp migrate --full --no-interactive --no-agent`

the rule must not run Prettier after its removal

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
▲ ⚠ Detected Husky — leaving its hooks, configuration, and dependencies unchanged. Migrate Husky manually before enabling Vite+ hooks.
● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 1 config update applied
• Prettier migrated to Oxfmt
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

```
{
  "name": "migration-prettier-lint-staged-config",
  "private": true,
  "scripts": {
    "prepare": "husky"
  },
  "devDependencies": {
    "husky": "^9.1.7",
    "lint-staged": "^16.2.7",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file packages/app/.lintstagedrc.json`

```
{
  "*.ts": "vp fmt --no-error-on-unmatched-pattern"
}
```
