# commonjs_inherited_client_build

A CommonJS config. The client build inherits `build`, which the migration cannot edit. The SSR build sets its own minifier.

## `vpt rm vite.config.ts`


## `vpt write-file vite.config.cjs 'const commonBuild = { minify: '\''esbuild'\'' };

module.exports = {
  build: commonBuild,
  environments: { ssr: { build: { minify: '\''esbuild'\'' } } },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the check resolves the CommonJS config and warns about the client build

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.cjs: esbuild minification (`build.minify: 'esbuild'`) needs the `esbuild` package, which Vite 8 no longer installs. Add `esbuild` to devDependencies, or set `build.minify` to `true` to use Oxc. An environment that sets its own `build.minify` needs the same change. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```

## `vpt print-file vite.config.cjs`

only the SSR literal changes

```
const commonBuild = { minify: 'esbuild' };

module.exports = {
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  build: commonBuild,
  environments: { ssr: { build: { minify: true } } },
};
```
