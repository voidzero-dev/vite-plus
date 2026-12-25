# css_only_settings

Only the CSS minifier selects esbuild.

## `vpt write-file vite.config.ts 'export default {
  esbuild: { legalComments: '\''none'\'', charset: '\''ascii'\'', drop: ['\''console'\''] },
  build: { cssMinify: '\''esbuild'\'' },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning names the CSS settings that Lightning CSS does not apply, and not `esbuild.drop`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Lightning CSS...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Lightning CSS
! Warnings:
  - vite.config.ts: Lightning CSS does not apply the esbuild minify settings (`esbuild.legalComments`, `esbuild.charset`). Check the CSS output, or set `build.cssMinify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#css-minification-by-lightning-css
```

## `vpt print-file vite.config.ts`

```
export default {
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  esbuild: { legalComments: 'none', charset: 'ascii', drop: ['console'] },
  build: { cssMinify: true },
};
```
