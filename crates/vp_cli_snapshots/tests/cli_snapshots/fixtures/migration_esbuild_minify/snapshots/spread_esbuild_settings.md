# spread_esbuild_settings

A spread supplies the `esbuild` option.

## `vpt write-file vite.config.ts 'const shared = { esbuild: { drop: ['\''console'\''] } };

export default {
  ...shared,
  build: { minify: '\''esbuild'\'' },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning names `esbuild.drop` from the resolved config

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
  - Skipped the default lint config because other code in vite.config.ts, such as a spread, can also set it. If no code sets it, add `lint: {"options":{"typeAware":true,"typeCheck":true}}` to the config.
```

## `vpt print-file vite.config.ts`

```
const shared = { esbuild: { drop: ['console'] } };

export default {
  ...shared,
  build: { minify: true },
};
```
