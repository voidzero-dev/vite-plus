# migration_existing_git_hook_tsx

Migration rewrites the `seed` script to `vpx`, but the commit-msg hook that stays active still needs `tsx`.

## `git init`


## `vpt write-file package.json '{
  "name": "existing-hook-tsx",
  "scripts": {
    "seed": "tsx scripts/seed.ts"
  },
  "devDependencies": {
    "tsx": "^4.20.0",
    "vite": "^7.0.0"
  }
}
'`


## `vpt write-file scripts/seed.ts 'export {};
'`


## `vpt write-file scripts/commit-msg.ts 'export {};
'`


## `vpt write-file .git/hooks/commit-msg '#'\!'/bin/sh
./node_modules/.bin/tsx scripts/commit-msg.ts "$1"
'`


## `vpt chmod +x .git/hooks/commit-msg`


## `vp migrate --no-interactive`

the hook stays active

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Detected existing Git hooks (commit-msg) — skipping git hooks setup, because Git would no longer run them. Pass --hooks to replace them, see https://viteplus.dev/guide/migrate#git-hook-tools
● tsx scripts detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
• tsx scripts migrated to Vite+
! Warnings:
  - Kept the tsx devDependency in package.json: .git/hooks/commit-msg still uses tsx.
```

## `vpt print-file package.json`

`tsx` stays for the hook

```
{
  "name": "existing-hook-tsx",
  "scripts": {
    "seed": "vpx scripts/seed.ts"
  },
  "devDependencies": {
    "tsx": "^4.20.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
