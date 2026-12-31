# migration_yarn_path_upgrade

## `vpt json-edit package.json packageManager yarn@1.22.22`


## `vpt write-file .yarnrc.yml 'yarnPath: .yarn/releases/yarn-4.5.0.cjs
nodeLinker: node-modules
'`


## `vpt rm -f ../home/.vite-plus/bin/yarn ../home/.vite-plus/bin/yarn.exe`


## `vp migrate --no-interactive`

the managed launcher runs the upgrade, because PATH has no Yarn

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
```

## `vpt print-file package.json`

the upgrade changed the only declaration

```
{
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-yarn-path",
  "packageManager": "yarn@4.19.0",
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vpt print-file .yarnrc.yml`

the new Yarn checks the release age

```
yarnPath: .yarn/releases/yarn-4.19.0.cjs
nodeLinker: node-modules
npmPreapprovedPackages:
  - vite-plus
  - '@voidzero-dev/*'
  - oxlint
  - '@oxlint/*'
  - tsrs
  - '@tsrs/*'
  - oxfmt
  - '@oxfmt/*'
  - '@oxc-project/*'
  - vitest
  - '@vitest/*'
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
```

## `vp migrate --no-interactive`

one migration completes the project

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
