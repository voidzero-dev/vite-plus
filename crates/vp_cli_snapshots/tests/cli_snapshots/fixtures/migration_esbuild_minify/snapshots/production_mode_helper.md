# production_mode_helper

A helper selects esbuild for the default production build only.

## `vpt write-file vite.config.ts 'const getBuild = (mode) => ({ minify: mode === '\''production'\'' ? '\''esbuild'\'' : false });

export default ({ mode }) => ({ build: getBuild(mode) });
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the check resolves the config as `vp build` does, so it warns

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
! Warnings:
  - vite.config.ts: esbuild minification (`build.minify: 'esbuild'`) needs the `esbuild` package, which Vite 8 no longer installs. Add `esbuild` to devDependencies, or set `build.minify` to `true` to use Oxc. An environment that sets its own `build.minify` needs the same change. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
