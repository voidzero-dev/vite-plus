# migration_kept_tools_already_vite_plus

## `vp migrate --no-interactive`

`--full` converts only root configs, so package configs do not trigger the hint

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp migrate --full --no-interactive`

package configs need a manual migration

```
VITE+ - The Unified Toolchain for the Web

▲ ESLint detected in workspace packages but no root config found. Package-level ESLint must be migrated manually.
▲ Prettier detected in workspace packages but no root config found. Package-level Prettier must be migrated manually.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
• 2 config updates applied
```

## `vpt rm -r packages/app/.prettierrc packages/app/eslint.config.mjs .vite-hooks`

```
```

## `vp migrate --full --no-interactive`

without any config, `--full` still sets up Git hooks and prints no ESLint or Prettier warning

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
```

## `vpt stat-file .vite-hooks/pre-commit --assert file`

```
.vite-hooks/pre-commit: file
```
