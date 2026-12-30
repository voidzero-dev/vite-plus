# migration_yarn_path

## `vp migrate --no-interactive`

the lockfile selects Yarn, and `yarnPath` selects Yarn 3

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
```

## `vpt print-file package.json`

Yarn 3 has no catalogs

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

Yarn 3 rejects `npmPreapprovedPackages`

```
yarnPath: .yarn/releases/yarn-3.8.7.cjs
nodeLinker: node-modules
```

## `vp migrate --no-interactive`

one migration completes the project

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using yarn for this migration without adding a pin. To declare it, add `"packageManager": "yarn@<version>"` to package.json, or run `vp env pin yarn@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
