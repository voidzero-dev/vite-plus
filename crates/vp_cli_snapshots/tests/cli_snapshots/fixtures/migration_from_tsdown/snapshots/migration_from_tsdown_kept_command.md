# migration_from_tsdown_kept_command

Keep tsdown for a command that migration does not rewrite, also on a second migration.

## `vpt json-edit package.json scripts.release 'env NODE_ENV=production tsdown'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied, 1 file had imports rewritten
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "tsdown": "^0.5.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-from-tsdown",
  "scripts": {
    "build": "vp pack --copy public",
    "build:dts": "vp pack --dts",
    "build:watch": "vp pack --watch",
    "release": "env NODE_ENV=production tsdown",
    "prepare": "vp config"
  }
}
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "tsdown": "^0.5.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-from-tsdown",
  "scripts": {
    "build": "vp pack --copy public",
    "build:dts": "vp pack --dts",
    "build:watch": "vp pack --watch",
    "release": "env NODE_ENV=production tsdown",
    "prepare": "vp config"
  }
}
```
