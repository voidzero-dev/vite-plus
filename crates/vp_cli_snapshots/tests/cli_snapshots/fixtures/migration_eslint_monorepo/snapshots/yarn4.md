# yarn4

Yarn 4 does not offer a script the commands that the workspace root installs, so the package that only used ESLint gets vite-plus.

## `vpt replace-file-content package.json 'pnpm@10.18.0"' 'yarn@4.12.0",
  "workspaces": ["packages/*"]'`


## `vpt rm pnpm-workspace.yaml`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Vite+ does not currently support Yarn Plug'n'Play (PnP).
◆ ✔ Switched Yarn to node-modules mode
◇ Migrated . to Vite+ <version>
• Node <version>  yarn <version>
• 4 config updates applied
• ESLint rules migrated to Oxlint
• Package manager settings configured
```

## `vpt print-file packages/utils/package.json`

```
{
  "name": "@test/utils",
  "scripts": {
    "lint": "vp lint ."
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  }
}
```
