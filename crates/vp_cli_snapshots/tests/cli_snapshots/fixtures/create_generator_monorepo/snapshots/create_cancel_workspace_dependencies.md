# create_cancel_workspace_dependencies

Cancelling the second package selection also discards the first selection.

## `vpt write-file apps/shared/package.json '{"name":"shared"}'`


## `vp create vite:generator --directory tools/my-generator --no-agent --no-editor`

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

› Add workspace dependencies to tools/my-generator?
  › ◻ dependencies
    ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `space`

**→ expect-milestone:** `multiselect:dependency-types:0:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

› Add workspace dependencies to tools/my-generator?
  › ◼ dependencies
    ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `multiselect:dependency-types:1:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

› Add workspace dependencies to tools/my-generator?
    ◼ dependencies
  › ◻ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `space`

**→ expect-milestone:** `multiselect:dependency-types:1:2`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

› Add workspace dependencies to tools/my-generator?
    ◼ dependencies
  › ◼ devDependencies
    ◻ peerDependencies
    ◻ optionalDependencies
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `multiselect:workspace-dependencies:0:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

◇ Add workspace dependencies to tools/my-generator?
  dependencies, devDependencies

› Which packages should be added as dependencies to tools/my-generator?
  › ◻ apps/shared
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `space`

**→ expect-milestone:** `multiselect:workspace-dependencies:0:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

◇ Add workspace dependencies to tools/my-generator?
  dependencies, devDependencies

› Which packages should be added as dependencies to tools/my-generator?
  › ◼ apps/shared
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `multiselect:workspace-dependencies:0:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

◇ Add workspace dependencies to tools/my-generator?
  dependencies, devDependencies

◇ Which packages should be added as dependencies to tools/my-generator?
  apps/shared

› Which packages should be added as devDependencies to tools/my-generator?
  › ◻ apps/shared
  ↑/↓ navigate · Space select · Enter confirm
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

◇ Add workspace dependencies to tools/my-generator?
  dependencies, devDependencies

◇ Which packages should be added as dependencies to tools/my-generator?
  apps/shared

■ Which packages should be added as devDependencies to tools/my-generator?

Operation cancelled
```

## `vpt print-file tools/my-generator/package.json`

```
{
  "name": "my-generator",
  "version": "0.0.0",
  "private": true,
  "description": "Generate new components for our monorepo",
  "keywords": [
    "vite-plus-generator"
  ],
  "bin": "./bin/index.ts",
  "type": "module",
  "scripts": {
    "test": "vp test",
    "dev": "node bin/index.ts"
  },
  "dependencies": {
    "bingo": "^0.18.0",
    "zod": "^4.4.3"
  },
  "devDependencies": {
    "@types/node": "catalog:",
    "typescript": "catalog:"
  },
  "engines": {
    "node": ">=22.18.0"
  }
}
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
