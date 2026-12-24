# node_preflight_workspace

Migrate a workspace package with browser tests from an unsupported runtime. The scan of its sources stops early.

## `vpt write-file .node-version '20.20.2
'`


## `vpt write-file pnpm-workspace.yaml 'packages:
  - packages/*
'`


## `vpt write-file packages/app/package.json '{ "name": "app", "devDependencies": { "vitest": "4.1.11" } }'`


## `vpt write-file packages/app/setup.ts 'import '\''@vitest/browser/context'\'';
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 files had imports rewritten
```

## `vpt print-file .node-version packages/app/setup.ts packages/app/package.json`

```
22.18.0
import 'vite-plus/test/browser/context';
{"name":"app","devDependencies":{"vitest":"catalog:","vite-plus":"catalog:"}}
```
