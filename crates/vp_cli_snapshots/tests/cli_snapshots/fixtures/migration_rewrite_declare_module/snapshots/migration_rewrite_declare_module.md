# migration_rewrite_declare_module

## `vpt write-file node_modules/vitest/package.json '{"name":"vitest","version":"4.1.11"}'`

record the original runner version without adding a direct dependency


## `vp migrate --no-interactive`

move the vitest declaration to vite-plus/test

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 1 file had imports rewritten
```

## `vpt print-file src/index.ts`

declare module 'vitest' moves, and declare module 'vite' outside config files is preserved: through the core alias a 'vite' augmentation reaches the UserConfig that types vite-plus defineConfig

```
import type { RuntimeEnvConfig } from './runtime.env.config.js';
import type { RuntimeHtmlConfig } from './runtime.html.config.js';
import type {} from 'vite-plus/test';

declare module 'vite' {
  interface UserConfig {
    /**
     * Options for vite-plugin-runtime-env
     */
    runtimeEnv?: RuntimeEnvConfig;
    /**
     * Options for vite-plugin-runtime-html
     */
    runtimeHtml?: RuntimeHtmlConfig;
  }
}

declare module 'vite-plus/test' {
  export const describe: any;
  export const it: any;
  export const expect: any;
  export const beforeAll: any;
  export const afterAll: any;
}

declare module 'vitest/config' {
  export function defineConfig(config: any): any;
  const _default: typeof defineConfig;
  export default _default;
}
```

## `vpt print-file package.json`

check package.json

```
{
  "name": "migration-rewrite-declare-module",
  "devDependencies": {
    "vitest": "catalog:",
    "vite-plus": "catalog:"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

check pnpm-workspace.yaml has overrides and catalog

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vitest: <version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
  vitest@*: 'catalog:'
```
