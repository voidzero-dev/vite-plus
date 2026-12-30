# migration_from_tsdown_function_config

Add `pack` to a Vite config that exports a function without `defineConfig`, and list the tsdown config in the composite TypeScript project of the Vite config.

## `vpt write-file tsconfig.node.json '{ "compilerOptions": { "composite": true }, "include": ["vite.config.ts"] }
'`


## `vpt write-file vite.config.ts 'import type { UserConfig } from '\''vite'\'';

export default ({ mode }: { mode: string }): UserConfig => {
  return { base: mode === '\''production'\'' ? '\''/app/'\'' : '\''/'\'' };
};
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 2 files had imports rewritten
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file vite.config.ts tsconfig.node.json`

```
import tsdownConfig from './tsdown.config.js';

import type { UserConfig } from 'vite-plus';

export default ({ mode }: { mode: string }): UserConfig => {
  return {
    staged: {
      "*": "vp check --fix"
    },
    pack: tsdownConfig,
    fmt: {},
    lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
    base: mode === 'production' ? '/app/' : '/' };
};
{
  "compilerOptions": {
    "composite": true
  },
  "include": [
    "vite.config.ts",
    "tsdown.config.ts"
  ]
}
```

## `vp migrate --no-interactive`

should not change the project again

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
