# workspace_app_first

The `app` package spreads the config of the `shared` package. The migration visits `app` first, before it switches `shared`.

## `vpt rm vite.config.ts`


## `vpt json-edit package.json workspaces '["packages/*"]'`


## `vpt write-file packages/app/package.json '{ "name": "app", "private": true }
'`


## `vpt write-file packages/app/vite.config.ts 'import shared from '\''../shared/vite.config.ts'\'';

export default { ...shared };
'`


## `vpt write-file packages/shared/package.json '{ "name": "shared", "private": true }
'`


## `vpt write-file packages/shared/vite.config.ts 'export default { build: { minify: '\''esbuild'\'' } };
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the check resolves `app` after the migration switches `shared`, so it does not warn

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied
• Minification switched from esbuild to Oxc
```
