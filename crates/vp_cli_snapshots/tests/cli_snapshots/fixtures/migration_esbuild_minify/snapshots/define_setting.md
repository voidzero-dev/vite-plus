# define_setting

esbuild replaces `esbuild.define` in each chunk while it minifies. Oxc applies it only to TypeScript and JSX modules.

## `vpt write-file vite.config.ts 'export default {
  build: { minify: '\''esbuild'\'' },
  esbuild: { define: { APP_VERSION: JSON.stringify('\''1.2.3'\'') } },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning points `esbuild.define` to the top-level `define` option

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.define`). Set the top-level `define` option in place of `esbuild.define`, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
