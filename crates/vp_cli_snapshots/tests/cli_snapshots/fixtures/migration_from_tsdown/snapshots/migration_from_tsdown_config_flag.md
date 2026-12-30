# migration_from_tsdown_config_flag

Drop the default config file from a script, and keep tsdown for a script that builds with another one.

## `vpt json-edit package.json scripts.build 'tsdown --config tsdown.config.ts'`


## `vpt json-edit package.json scripts.build:umd 'tsdown --config tsdown.umd.config.ts'`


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
    "build": "vp pack",
    "build:dts": "vp pack --dts",
    "build:umd": "tsdown --config tsdown.umd.config.ts",
    "build:watch": "vp pack --watch",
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
    "build": "vp pack",
    "build:dts": "vp pack --dts",
    "build:umd": "tsdown --config tsdown.umd.config.ts",
    "build:watch": "vp pack --watch",
    "prepare": "vp config"
  }
}
```
