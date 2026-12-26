# environment_settings

Only the client environment selects esbuild, and the config sets `esbuild.drop`.

## `vpt write-file vite.config.ts 'export default {
  esbuild: { drop: ['\''console'\''] },
  environments: { client: { build: { minify: '\''esbuild'\'' } } },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

to keep esbuild, the warning points to `environments.client.build.minify`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `environments.client.build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
