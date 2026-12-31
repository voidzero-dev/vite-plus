# migration_replaced_sourced_git_hook_tsx

With `--hooks`, Vite+ hooks replace the commit-msg hook, so nothing loads the script that needs `tsx`.

## `git init`


## `vpt write-file package.json '{
  "name": "sourced-hook-tsx",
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
. "$(dirname "$0")/common.sh"
'`


## `vpt write-file .git/hooks/common.sh 'node --import tsx scripts/commit-msg.ts "$1"
'`


## `vpt chmod +x .git/hooks/commit-msg`


## `vp migrate --no-interactive --hooks`

--hooks replaces the hook

```
VITE+ - The Unified Toolchain for the Web

● tsx scripts detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
• tsx scripts migrated to Vite+
• Git hooks configured
```

## `vpt print-file package.json`

`tsx` is gone

```
{
  "name": "sourced-hook-tsx",
  "scripts": {
    "seed": "vpx scripts/seed.ts",
    "prepare": "(vp config || echo skipped)"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
