# separate_ssr_build

The client sets its own minifier. A separate `vite build --ssr` build inherits the top-level esbuild minifier.

## `vpt json-edit package.json scripts '{"build":"vite build","build:server":"vite build --ssr ./server.js"}'`


## `vpt write-file vite.config.ts 'export default {
  build: { minify: '\''esbuild'\'' },
  esbuild: { drop: ['\''console'\''] },
  environments: { client: { build: { minify: '\''terser'\'' } } },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the server build switches to Oxc, so the warning names `esbuild.drop`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: Oxc does not apply the esbuild minify settings (`esbuild.drop`). Port them to `build.rolldownOptions.output.minify` where Oxc supports them, or set `build.minify: 'esbuild'` again and add `esbuild` to devDependencies. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```
