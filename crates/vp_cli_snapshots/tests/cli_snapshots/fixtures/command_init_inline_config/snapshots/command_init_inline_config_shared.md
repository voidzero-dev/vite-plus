# command_init_inline_config_shared

The config spreads a shared object, which can also set the keys. `--init` adds no default block. `--migrate` adds the Prettier settings after the spread and keeps the Oxfmt file for a check.

## `vpt write-file .prettierrc.json '{ "semi": false }
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

const shared = { fmt: { printWidth: 120 } };

export default defineConfig(() => ({ ...shared, server: { port: 3000 } }));
'`


## `vp lint --init`

```
Skipped initialization: other code in 'vite.config.ts', such as a spread, can also set 'lint'. If no code sets it, add 'lint' to the config.
```

## `vp fmt --init`

```
Skipped initialization: other code in 'vite.config.ts', such as a spread, can also set 'fmt'. If no code sets it, add 'fmt' to the config.
```

## `vp fmt --migrate=prettier`

```

Please review:
  - "printWidth" is not set in Prettier config, defaulting to 80 (Oxfmt default: 100)
warn: Kept .oxfmtrc.json because other code in vite.config.ts, such as a spread, can also set `fmt`. Check that the merged config applies, then delete the file if nothing else uses it.
Added 'fmt' to 'vite.config.ts'.
```

## `vpt print-file vite.config.ts .oxfmtrc.json`

```
import { defineConfig } from "vite-plus"

const shared = { fmt: { printWidth: 120 } }

export default defineConfig(() => ({
  ...shared,
  fmt: {
    semi: false,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
  server: { port: 3000 },
}))
{
  "semi": false,
  "printWidth": 80,
  "sortPackageJson": false,
  "ignorePatterns": []
}
```

## `vpt stat-file .oxlintrc.json --assert missing`

```
.oxlintrc.json: missing
```
