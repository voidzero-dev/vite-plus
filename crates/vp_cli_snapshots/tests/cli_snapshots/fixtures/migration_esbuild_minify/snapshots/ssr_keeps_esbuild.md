# ssr_keeps_esbuild

A spread selects esbuild at the top level, which SSR inherits. The client environment sets its own literal.

## `vpt write-file vite.config.ts 'const shared = { build: { minify: '\''esbuild'\'' } };

export default {
  ...shared,
  esbuild: { drop: ['\''console'\''] },
  environments: { client: { build: { minify: '\''esbuild'\'' } }, ssr: {} },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the client switches to Oxc and loses `esbuild.drop`, and SSR still needs esbuild

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: esbuild minification (`build.minify: 'esbuild'`) needs the `esbuild` package, which Vite 8 no longer installs. Add `esbuild` to devDependencies, or set `build.minify` to `true` to use Oxc. An environment that sets its own `build.minify` needs the same change. See https://vite.dev/guide/migration#javascript-minification-by-oxc
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `environments.client.build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
  - Skipped the default lint config because other code in vite.config.ts, such as a spread, can also set it. If no code sets it, add `lint: {"options":{"typeAware":true,"typeCheck":true}}` to the config.
```
