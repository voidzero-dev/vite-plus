# migration_yarn_path_below_catalog

## `vpt write-file .yarnrc.yml 'yarnPath: .yarn/releases/yarn-4.5.0.cjs
nodeLinker: node-modules
'`


## `vp migrate --no-interactive`

an upgrade of Yarn adds a `packageManager` pin, so a project without one keeps its release

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
```

## `vpt print-file package.json`

Yarn 4.5 has no default catalogs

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

## `vpt print-file .yarnrc.yml`

```
yarnPath: .yarn/releases/yarn-4.5.0.cjs
nodeLinker: node-modules
```
