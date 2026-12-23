# migration_full_tanstack_baseurl

## `vpt chmod +x fix-baseurl.mjs`


## `vpt json-edit package.json devDependencies '{"vite-plus":"^0.1.21"}'`


## `vpt write-file pnpm-workspace.yaml 'packages: [apps/*]'`


## `vpt write-file apps/web/package.json '{"name":"web","dependencies":{"@tanstack/react-start":"*"}}'`


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`


## `vpt print-file vite.config.ts`

The first migration excludes the generated route tree from both tools after removing baseUrl.

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {"ignorePatterns":["apps/web/src/routeTree.gen.ts"]},
  lint: {"ignorePatterns": ["apps/web/src/routeTree.gen.ts"], "rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
});
```

## `vpt cp vite.config.ts config.before`


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`


## `node -e 'const fs = require('\''node:fs'\''); require('\''node:assert/strict'\'').deepEqual(fs.readFileSync('\''vite.config.ts'\''), fs.readFileSync('\''config.before'\''));'`

A second full migration leaves the root config byte-for-byte unchanged.

```
```
