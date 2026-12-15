# create_empty_dependency_types

Enter with no dependency types selected still finishes scaffolding.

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

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

◇ Add workspace dependencies to generators/my-generator?
  none

◇ Scaffolded generators/my-generator with generator scaffold
• Node <version>  pnpm <version>
→ Next: cd generators/my-generator && vp run
```

## `vpt print-file pnpm-workspace.yaml`

```
packages:
  - apps/*
  - tools/*
  - generators/*

catalog:
  "@types/node": ^24
  typescript: ^5
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  create: {
    defaultTemplate: "@acme",
    templates: [
      {
        name: "my-generator",
        description: "Generate new components for our monorepo",
        template: "./generators/my-generator",
      },
    ],
  },
});
```
