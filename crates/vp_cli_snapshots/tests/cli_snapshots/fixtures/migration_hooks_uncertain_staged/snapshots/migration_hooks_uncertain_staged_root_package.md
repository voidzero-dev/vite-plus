# migration_hooks_uncertain_staged_root_package

The root is one of the workspace packages, but its hooks are not the hooks of another package.

## `git init`


## `vpt write-file package.json '{
  "name": "migration-hooks-uncertain-staged-root-package",
  "private": true,
  "scripts": {
    "prepare": "vp config --hooks-dir .config/hooks"
  },
  "devDependencies": {
    "vite-plus": "latest"
  },
  "packageManager": "pnpm@12.11.2"
}
'`


## `vpt write-file pnpm-workspace.yaml 'packages:
  - .
  - packages/*
'`


## `vpt write-file .config/hooks/pre-commit 'vp staged
'`


## `vp migrate --no-interactive --hooks`

the dispatcher for the existing hook is set up

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Git hooks configured
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `git config --local core.hooksPath`

```
.config/hooks/_
```
