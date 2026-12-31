# migration_yarn_path_classic_launcher

## `vpt json-edit package.json packageManager yarn@1.22.22`


## `vpt write-file .yarnrc.yml 'yarnPath: .yarn/releases/yarn-3.8.7.cjs
'`


## `vp migrate --no-interactive`

Yarn Classic has no Plug'n'Play, but Yarn 3 uses it by default

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Vite+ does not currently support Yarn Plug'n'Play (PnP).
◆ ✔ Switched Yarn to node-modules mode
◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 2 config updates applied
• Package manager settings configured
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "name": "migration-yarn-path",
  "packageManager": "yarn@1.22.22",
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vpt print-file .yarnrc.yml`

```
yarnPath: .yarn/releases/yarn-3.8.7.cjs
nodeLinker: node-modules
```
