# environment_override

The client environment sets its own minifier from a variable. The top-level literal changes.

## `vpt write-file vite.config.ts 'const clientBuild = { minify: '\''esbuild'\'' };

export default {
  build: { minify: '\''esbuild'\'' },
  environments: { client: { build: clientBuild } },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the warning names `environments.client.build.minify`

```
VITE+ - The Unified Toolchain for the Web

● esbuild minification detected. Switching to Oxc...
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
• Minification switched from esbuild to Oxc
! Warnings:
  - vite.config.ts: esbuild minification (`environments.client.build.minify: 'esbuild'`) needs the `esbuild` package, which Vite 8 no longer installs. Add `esbuild` to devDependencies, or set `environments.client.build.minify` to `true` to use Oxc. See https://vite.dev/guide/migration#javascript-minification-by-oxc
```

## `vpt print-file vite.config.ts`

only the top-level literal changes

```
const clientBuild = { minify: 'esbuild' };

export default {
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  build: { minify: true },
  environments: { client: { build: clientBuild } },
};
```
