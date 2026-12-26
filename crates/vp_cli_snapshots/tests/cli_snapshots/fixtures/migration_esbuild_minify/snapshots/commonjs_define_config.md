# commonjs_define_config

A CommonJS config that calls `defineConfig` from `require('vite')`.

## `vpt rm vite.config.ts`


## `vpt write-file vite.config.cjs 'const { defineConfig } = require('\''vite'\'');

module.exports = defineConfig({
  build: { minify: '\''esbuild'\'' },
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the check resolves the CommonJS config and warns about the esbuild minifier

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 file had imports rewritten
! Warnings:
  - vite.config.cjs: esbuild minification (`build.minify: 'esbuild'`) needs the `esbuild` package, which Vite 8 no longer installs. Add `esbuild` to devDependencies, or set `build.minify` to `true` to use Oxc. An environment that sets its own `build.minify` needs the same change. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
