# css_settings_variable

A variable supplies `esbuild.legalComments` with the value that Vite uses by default.

## `vpt write-file vite.config.ts 'const esbuild = { legalComments: '\''none'\'' };

export default { build: { cssMinify: '\''esbuild'\'' }, esbuild };
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

Lightning CSS keeps legal comments, so the warning names `esbuild.legalComments`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Lightning CSS...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Lightning CSS
! Warnings:
  - vite.config.ts: Lightning CSS does not apply the esbuild minify settings (`esbuild.legalComments`). Check the CSS output, or set `build.cssMinify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#css-minification-by-lightning-css
```
