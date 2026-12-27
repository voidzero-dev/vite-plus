# migration_oxc_config_files_types

The lint config keeps the import of `UserConfig` from `vite`. `--full` merges the JSON config, then loads the types of Vite+ for the new block.

## `vpt rm oxfmt.config.ts oxlint.config.ts`


## `vpt json-edit package.json scripts {}`


## `vpt json-edit package.json devDependencies '{ "vite-plus": "latest" }'`


## `vpt write-file .oxlintrc.json '{ "jsPlugins": [{ "name": "vite-plus", "specifier": "vite-plus/oxlint-plugin" }], "options": { "typeAware": true, "typeCheck": true }, "overrides": [{ "files": ["vite.config.ts"], "rules": { "vite-plus/prefer-vite-plus-imports": "off" } }] }
'`


## `vpt write-file vite.config.ts 'import type { UserConfig } from '\''vite'\''

const config: UserConfig = { server: { port: 3333 } }
export default config
'`


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• 1 config update applied
• Package manager settings configured
```

## `vpt print-file vite.config.ts`

```
/// <reference types="vite-plus" />
import type { UserConfig } from "vite";

const config: UserConfig = {
  lint: {
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
    },
    overrides: [
      {
        files: ["vite.config.ts"],
        rules: {
          "vite-plus/prefer-vite-plus-imports": "off",
        },
      },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
  },
  server: { port: 3333 },
};
export default config;
```

## `vp check vite.config.ts`

The type check accepts the `lint` block.

```
VITE+ - The Unified Toolchain for the Web

pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 1 file (<duration>, <n> threads)
```
