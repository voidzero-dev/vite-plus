# command_init_inline_config_migrate_shared

A shared object sets `fmt` only in CI. The Prettier settings go after its spread, so they apply in CI too.

## `vpt write-file .prettierrc.json '{ "semi": false }
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = process.env.CI ? { fmt: { printWidth: 120 } } : {};

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }));
'`


## `vp fmt --migrate=prettier`

```

Please review:
  - "printWidth" is not set in Prettier config, defaulting to 80 (Oxfmt default: 100)
warn: The new fmt config replaces the one that another object in vite.config.ts can set.
Added 'fmt' to 'vite.config.ts'.
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from "vite-plus";

const shared = process.env.CI ? { fmt: { printWidth: 120 } } : {};

export default defineConfig(() => ({
  ...shared,
  fmt: {
    semi: false,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
  server: { port: 3000 },
}));
```

## `vpt stat-file .oxfmtrc.json --assert missing`

```
.oxfmtrc.json: missing
```
