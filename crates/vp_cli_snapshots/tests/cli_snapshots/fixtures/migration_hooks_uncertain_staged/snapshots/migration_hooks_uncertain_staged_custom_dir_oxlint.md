# migration_hooks_uncertain_staged_custom_dir_oxlint

Only a hook in the directory of the `prepare` script runs Oxlint, and Git does not use that directory before the migration.

## `git init`


## `vpt write-file package.json '{
  "name": "migration-hooks-uncertain-staged-custom-dir-oxlint",
  "private": true,
  "type": "module",
  "scripts": {
    "prepare": "vp config --hooks-dir .config/hooks"
  },
  "devDependencies": {
    "oxlint": "^1.99.0",
    "vite-plus": "latest"
  },
  "packageManager": "pnpm@12.11.2"
}
'`


## `vpt write-file .gitignore 'node_modules
'`


## `vpt write-file .config/hooks/pre-commit 'oxlint vite.config.ts
'`


## `vp migrate --no-interactive --hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Git hooks configured
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

Oxlint stays in the project

```
{
  "name": "migration-hooks-uncertain-staged-custom-dir-oxlint",
  "private": true,
  "type": "module",
  "scripts": {
    "prepare": "vp config --hooks-dir .config/hooks"
  },
  "devDependencies": {
    "oxlint": "^1.99.0",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
```

## `git config --local core.hooksPath`

```
.config/hooks/_
```

## `git add vite.config.ts`


## `git -c commit.gpgsign=false commit --quiet -m test`

the hook finds Oxlint

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
