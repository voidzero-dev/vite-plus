# migration_yarn_path_dev_engines

## `vpt json-edit package.json devEngines '{"packageManager":{"name":"yarn","version":"1.22.22"}}'`


## `vpt write-file .yarnrc.yml 'yarnPath: .yarn/releases/yarn-4.5.0.cjs
nodeLinker: node-modules
'`


## `vp migrate --no-interactive`

an upgrade of Yarn adds a `packageManager` field, which conflicts with `devEngines`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
```

## `vpt json-edit package.json devDependencies.vite-plus 0.2.0`


## `vp migrate --no-interactive`

an upgrade of Vite+ also keeps the Yarn release

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  yarn <version>
• Dependencies:
    vite-plus  0.2.0 → <version>
    vite             → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

`devEngines` stays the only declaration

```
{
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "devEngines": {
    "packageManager": {
      "name": "yarn",
      "version": "<version>"
    }
  },
  "name": "migration-yarn-path",
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
