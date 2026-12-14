# supported_setting

esbuild applies `esbuild.supported` when it minifies, so the setting limits the output syntax.

## `vpt write-file vite.config.ts 'export default {
  esbuild: { supported: { '\''optional-chain'\'': false } },
  build: { minify: '\''esbuild'\'' },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning names `esbuild.supported` and points to `build.target`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.supported`). Set `build.target` in place of `esbuild.supported`, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
