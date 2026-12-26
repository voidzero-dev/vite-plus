# migration_prettier_rerun_config_function

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\''; export default defineConfig(() => ({ server: { port: 3000 } }));'`


## `vp migrate --full --no-interactive`

A config function without parameters accepts the Prettier options

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 2 config updates applied
• Prettier migrated to Oxfmt
• Package manager settings configured
```

## `vpt stat-file .prettierrc.json --assert-not file`

```
.prettierrc.json: missing
```

## `vpt print-file vite.config.ts`

The function keeps its shape and gets the fmt block

```
import { defineConfig } from "vite-plus";
export default defineConfig(() => ({
  staged: {
    "*": "vp check --fix"
  },
  fmt: {
    semi: true,
    singleQuote: true,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
  server: { port: 3000 },
}));
```
