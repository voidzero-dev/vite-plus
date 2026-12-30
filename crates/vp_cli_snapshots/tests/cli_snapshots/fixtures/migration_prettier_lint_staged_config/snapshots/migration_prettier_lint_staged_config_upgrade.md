# migration_prettier_lint_staged_config_upgrade

Prettier runs only in the lint-staged config file of a workspace package

## `git init`


## `vp migrate --no-interactive --strict`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix --no-fmt` for new lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp check --fix --no-fmt`

the suggested command keeps the Prettier formatting of the package

```
VITE+ - The Unified Toolchain for the Web

pass: Found no warnings or lint errors in 1 file (<duration>, <n> threads)
```

## `vpt print-file packages/app/index.ts`

```
export const value = 1
```
