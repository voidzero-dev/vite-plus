# migration_yarn_path_corepack

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vpt chmod +x system-bin/yarn`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive`

Corepack can pin Yarn when Vite+ asks for its version

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
```

## `vpt print-file package.json`

the project still declares no package manager

```
{
  "name": "migration-yarn-path",
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "scripts": {
    "prepare": "vp config"
  }
}
```

## `vpt rm corepack-cache`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive`

an up-to-date project needs no Yarn

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```

## `vpt stat-file corepack-cache`

Corepack downloaded nothing

```
corepack-cache: missing
```
