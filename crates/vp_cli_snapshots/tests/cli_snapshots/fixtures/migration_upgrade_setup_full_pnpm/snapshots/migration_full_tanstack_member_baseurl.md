# migration_full_tanstack_member_baseurl

## `vpt chmod +x fix-baseurl.mjs`


## `vpt json-edit package.json devDependencies '{"vite-plus":"^0.1.21"}'`


## `vpt write-file pnpm-workspace.yaml 'packages: [apps/*]'`


## `vpt write-file apps/web/package.json '{"name":"web","dependencies":{"@tanstack/react-start":"*"}}'`


## `vpt cp tsconfig.json apps/web/tsconfig.json`


## `vpt rm tsconfig.json`


## `VP_CLI_BIN=${workspace}/fix-baseurl.mjs vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`


## `vpt print-file apps/web/vite.config.ts`

Repairing the app's baseUrl enables its local lint settings.

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},

});
```

## `vpt print-file vite.config.ts`

The root fmt exclusion leaves the app's lint settings active.

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {"ignorePatterns":["apps/web/src/routeTree.gen.ts"]},

});
```
