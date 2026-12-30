# migration_from_tsup_kept_command

A script that migration does not rewrite runs tsdown instead of tsup, so tsdown stays.

## `vpt chmod +x tsdown-migrate-stub.mjs`


## `vpt json-edit package.json scripts.build 'env NODE_ENV=production tsup'`


## `vpt json-edit package.json devDependencies '{"tsup":"^8.5.0","vite-plus":"latest"}'`


## `vpt json-edit package.json devEngines.packageManager '{"name":"npm","version":">=10"}'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

upgrade the project first, so that the next run only migrates tsup


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`

the migration checks the dependencies again when it knows the version of the package manager

```
VITE+ - The Unified Toolchain for the Web

● tsup configuration detected. Auto-migrating to tsdown...
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite   → <version>
• 2 config updates applied, 1 file had imports rewritten
• tsup config migrated to tsdown (`vp pack`)
! Warnings:
  - tsdown-migrate: The splitting option is currently unsupported in tsdown. Code splitting is always enabled and cannot be disabled.
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file package.json`

the build script still finds tsdown

```
{
  "devDependencies": {
    "vite-plus": "<version>",
    "tsdown": "0.22.14"
  },
  "devEngines": {
    "packageManager": {
      "name": "npm",
      "version": ">=10"
    }
  },
  "name": "migration-from-tsup",
  "scripts": {
    "build": "env NODE_ENV=production tsdown"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```
