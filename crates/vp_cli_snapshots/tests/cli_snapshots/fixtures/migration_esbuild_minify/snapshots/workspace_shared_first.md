# workspace_shared_first

The `web` package spreads the config of the `shared` package and sets `esbuild.drop`. The `kit` package does the same and declares esbuild. The `lib` package sets `esbuild.drop` and does not select esbuild. The migration visits `shared` first.

## `vpt rm vite.config.ts`


## `vpt json-edit package.json workspaces '["packages/*"]'`


## `vpt write-file packages/web/package.json '{ "name": "web", "private": true }
'`


## `vpt write-file packages/web/vite.config.ts 'import shared from '\''../shared/vite.config.ts'\'';

export default { ...shared, esbuild: { drop: ['\''console'\''] } };
'`


## `vpt write-file packages/kit/package.json '{ "name": "kit", "private": true, "devDependencies": { "esbuild": "^0.28.0" } }
'`


## `vpt write-file packages/kit/vite.config.ts 'import shared from '\''../shared/vite.config.ts'\'';

export default { ...shared, esbuild: { drop: ['\''console'\''] } };
'`


## `vpt write-file packages/lib/package.json '{ "name": "lib", "private": true }
'`


## `vpt write-file packages/lib/vite.config.ts 'export default { esbuild: { drop: ['\''console'\''] } };
'`


## `vpt write-file packages/shared/package.json '{ "name": "shared", "private": true }
'`


## `vpt write-file packages/shared/vite.config.ts 'export default { build: { minify: '\''esbuild'\'' } };
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warnings are the same as with `app` first

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied
• Minification switched from esbuild to Oxc
! Warnings:
  - packages/kit/vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again. See https://vite.dev/guide/migration#javascript-minification-by-oxc
  - packages/web/vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
