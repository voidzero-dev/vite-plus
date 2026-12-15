# create_cancel_dependency_types

## `vpt write-file apps/shared/package.json '{"name":"shared"}'`


## `vp create vite:generator --directory generators/my-generator --no-agent --no-editor`

**→ expect-milestone:** `text:text:`

```
VITE+ - The Unified Toolchain for the Web

› Description:
  Generate new components for our monorepo
```

**← write-key:** `enter`

**→ expect-milestone:** `multiselect:dependency-types:0:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

› Add workspace dependencies to generators/my-generator?
  › ◻ dependencies
    ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

■ Add workspace dependencies to generators/my-generator?

Operation cancelled
```

## `vpt stat-file generators/my-generator/package.json --assert file`

```
generators/my-generator/package.json: file
```

## `vpt print-file pnpm-workspace.yaml`

```
packages:
  - apps/*
  - tools/*

catalog:
  "@types/node": ^24
  typescript: ^5
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: {
    defaultTemplate: '@acme',
  },
});
```
