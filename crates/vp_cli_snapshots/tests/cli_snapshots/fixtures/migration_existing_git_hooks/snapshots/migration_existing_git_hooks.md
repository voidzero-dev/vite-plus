# migration_existing_git_hooks

## `git init`


## `vpt write-file .git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x .git/hooks/pre-commit`


## `vp migrate --no-interactive`

hooks should be skipped because Git already runs a pre-commit hook

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Detected existing Git hooks (pre-commit) — skipping git hooks setup, because Git would no longer run them. Pass --hooks to replace them, see https://viteplus.dev/guide/migrate#git-hook-tools
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
```

## `git config --local core.hooksPath`

should stay unset

**Exit code:** 1

```
```

## `git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```

## `vp migrate --no-interactive --hooks`

--hooks replaces the existing hooks

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
• 1 config update applied
• Git hooks configured
```

## `git config --local core.hooksPath`

should be set to .vite-hooks/_

```
.vite-hooks/_
```
