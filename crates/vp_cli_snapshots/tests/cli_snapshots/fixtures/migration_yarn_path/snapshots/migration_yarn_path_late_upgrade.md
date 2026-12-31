# migration_yarn_path_late_upgrade

## `vpt write-file .yarnrc.yml 'yarnPath: .yarn/releases/yarn-4.5.0.cjs
nodeLinker: node-modules
'`


## `vp migrate --no-interactive --no-hooks`


## `vpt json-edit package.json packageManager yarn@1.22.22`


## `vp migrate --no-interactive --hooks`

the project is up to date for Yarn 4.5, but the setup of the hooks upgrades Yarn

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  yarn <version>
• Dependencies:
    vite   → <version>
• 1 config update applied
• Package manager settings configured
```

## `vpt print-file package.json`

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

the settings fit the new Yarn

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
