# migration_prettier_lint_staged_config_unsupported_files

Oxfmt does not support the staged files, but Prettier can format one of them with `--parser`

## `git init`


## `vpt write-file .gitignore node_modules`


## `vpt write-file .prettierrc.json '{ "semi": true }'`


## `vpt write-file packages/app/.lintstagedrc.json '{ "*": "prettier --write --ignore-unknown", ".firebaserc": "prettier --write --parser json" }'`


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
  - Kept prettier and its config for packages/app/.lintstagedrc.json ".firebaserc", because vp fmt has no --parser, and may not use the json parser for these files.
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file packages/app/.lintstagedrc.json`

```
{"*":"vp fmt --no-error-on-unmatched-pattern",".firebaserc":"prettier --write --parser json"}
```

## `vpt write-file packages/app/.gitignore dist`


## `git add packages/app/.gitignore`


## `vp exec lint-staged --quiet`

the hook passes if it has nothing to format

```
VITE+ - The Unified Toolchain for the Web
```

## `vpt write-file packages/app/.firebaserc '{"projects":   {}}'`


## `git add packages/app/.firebaserc`


## `vp exec lint-staged --quiet`

```
VITE+ - The Unified Toolchain for the Web
```

## `git show :packages/app/.firebaserc`

Prettier still formats the file

```
{ "projects": {} }
```
