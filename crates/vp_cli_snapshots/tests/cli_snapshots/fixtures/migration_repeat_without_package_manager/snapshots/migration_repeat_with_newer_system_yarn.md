# migration_repeat_with_newer_system_yarn

## `vpt write-file yarn.lock '# yarn lockfile v1
'`


## `vpt write-file .yarnrc.yml 'nodeLinker: node-modules
'`


## `vp migrate --no-interactive --no-hooks`


## `vpt print-file package.json`

the Yarn 1 lockfile selects Yarn 1, which has no catalogs

```
{
  "name": "migration-repeat-without-package-manager",
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```

## `vp migrate --no-interactive --no-hooks --editor vscode`

the setup of an editor does not start Yarn, so the summary shows no version

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  yarn
• Dependencies:
    vite   → <version>
```

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vpt chmod +x system-bin/yarn`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive --no-hooks`

the system Yarn 4 runs the install and checks the release age

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  yarn <version>
• Dependencies:
    vite   → <version>
• Package manager settings configured
```

## `vpt print-file package.json`

```
{
  "name": "migration-repeat-without-package-manager",
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```

## `vpt print-file .yarnrc.yml`

```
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

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
