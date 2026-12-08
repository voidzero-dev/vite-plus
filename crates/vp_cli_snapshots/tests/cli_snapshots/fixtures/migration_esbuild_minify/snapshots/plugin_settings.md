# plugin_settings

A plugin supplies `esbuild.drop` only while `build.minify` selects esbuild.

## `vpt write-file vite.config.ts 'export default {
  build: { minify: '\''esbuild'\'' },
  plugins: [
    {
      name: '\''production-options'\'',
      config(config) {
        if (config.build?.minify === '\''esbuild'\'') {
          return { esbuild: { drop: ['\''console'\''] } };
        }
      },
    },
  ],
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning names `esbuild.drop` from the config before the switch

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
