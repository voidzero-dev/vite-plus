# migration_repeat_with_uncached_corepack_yarn

## `vpt write-file yarn.lock '__metadata:
  version: 8
'`


## `vpt write-file .yarnrc.yml 'nodeLinker: node-modules
'`


## `vp migrate --no-interactive --no-hooks`


## `vpt print-file package.json`

the managed Yarn 4 supports catalogs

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

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vpt chmod +x corepack-bin/yarn`


## `PATH=${workspace}/corepack-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive --no-hooks --strict`

Corepack runs Yarn Classic, which cannot install `catalog:`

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
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  }
}
```

## `vpt rm -f corepack-cache`


## `PATH=${workspace}/corepack-bin${PATH_SEPARATOR}${PATH} vp migrate --no-interactive --no-hooks`

each Yarn release can install concrete versions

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
