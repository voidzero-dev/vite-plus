# migration_prettier_rerun_shared_config

The config spreads a shared object, which can also set the keys. Migration keeps the Oxfmt file for a check, and adds no default blocks and no hook.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = { fmt: { printWidth: 120 } };

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }));
'`


## `git init`


## `vp migrate --full --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• 1 config update applied
• Prettier migrated to Oxfmt
• Package manager settings configured
! Warnings:
  - Kept .oxfmtrc.json because other code in vite.config.ts, such as a spread, can also set `fmt`. Check that the merged config applies, then delete the file if nothing else uses it.
  - Skipped the pre-commit hook because other code in vite.config.ts, such as a spread, can also set `staged`. Add `staged: {"*":"vp check --fix"}` to the config, or a value such as `shared.staged` if a shared config sets it. Then run `vp migrate --hooks`.
```

## `vpt print-file package.json vite.config.ts .oxfmtrc.json`

```
{
  "name": "migration-prettier-rerun",
  "scripts": {
    "format": "vp fmt ."
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  }
}
import { defineConfig } from 'vite-plus';

const shared = { fmt: { printWidth: 120 } };

export default defineConfig(() => ({
  ...shared,
  fmt: {
    semi: true,
    singleQuote: true,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
  server: { port: 3000 },
}));
{
  "semi": true,
  "singleQuote": true,
  "printWidth": 80,
  "sortPackageJson": false,
  "ignorePatterns": []
}
```

## `vpt stat-file .vite-hooks --assert missing`

```
.vite-hooks: missing
```

## `vp migrate --full --no-interactive`

A second run does not change the merged settings.

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
This project is already using Vite+! Happy coding!
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

const shared = { fmt: { printWidth: 120 } };

export default defineConfig(() => ({
  ...shared,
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
