# banner_footer

esbuild adds `esbuild.banner` and `esbuild.footer` to each chunk while it minifies.

## `vpt write-file vite.config.ts 'export default {
  build: { minify: '\''esbuild'\'' },
  esbuild: {
    banner: '\''/*'\!' Copyright Sample */ var APP_VERSION = "1.2.3";'\'',
    footer: '\''window.done = true;'\'',
  },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning points the banner and the footer to the Rolldown output options

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.banner`, `esbuild.footer`). Set `build.rolldownOptions.output.postBanner` in place of `esbuild.banner` and `build.rolldownOptions.output.postFooter` in place of `esbuild.footer`, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
