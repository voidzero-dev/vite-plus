# migration_no_hooks_with_husky

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com -c commit.gpgsign=false commit -m init`


## `git config --local core.hooksPath .custom-hooks`


## `vp migrate --no-hooks --no-interactive`

--no-hooks should keep husky/lint-staged and preserve config

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
```

## `vpt print-file package.json`

prepare script, lint-staged config, check-staged script, and deps should all be preserved

```
{
  "name": "migration-no-hooks-with-husky",
  "scripts": {
    "prepare": "husky",
    "check-staged": "lint-staged"
  },
  "devDependencies": {
    "husky": "^9.1.7",
    "lint-staged": "^16.2.6",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "lint-staged": {
    "*.ts": "eslint --fix"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

check pnpm-workspace.yaml has overrides and catalog

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: "catalog:"
```

## `git config --local core.hooksPath`

The `prepare: husky` script must not replace the custom hooks path during migration installs.

```
.custom-hooks
```

## `vpt stat-file .husky`

no .husky directory

```
.husky: missing
```
