# create_cancel_agent_conflict

## `vpt write-file AGENTS.md 'Existing instructions'`


## `vp create vite:generator --directory tools/my-generator --no-editor`

**→ expect-milestone:** `text:text:`

```
VITE+ - The Unified Toolchain for the Web

› Description:
  Generate new components for our monorepo
```

**← write-key:** `enter`

**→ expect-milestone:** `select:select:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

› Agent instructions already exist at AGENTS.md.
    The Vite+ template includes guidance on `vp` commands, the build pipeline, and project conventions.
    Append
  › Skip: Leave existing file unchanged
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

◇ Description:
  Generate new components for our monorepo

■ Agent instructions already exist at AGENTS.md.
    The Vite+ template includes guidance on `vp` commands, the build pipeline, and project conventions.
  Skip

Operation cancelled
```

## `vpt print-file AGENTS.md`

```
Existing instructions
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
