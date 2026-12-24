# migration_from_tsdown_1

Upgrade a standalone tsdown 0.23 config, merge declaration settings into the existing tsc object, and preserve the result on a second migration.

## `vpt json-edit package.json packageManager pnpm@11.24.0`


## `vpt json-edit package.json devDependencies.tsdown 0.23.8`


## `vpt write-file node_modules/tsdown/package.json '{"name":"tsdown","version":"0.23.8"}'`


## `vpt cp tsdown-1.config.txt tsdown.config.ts`


## `vpt cp programmatic-build.txt build.mjs`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied, 2 files had imports rewritten
→ Manual follow-up:
  - Please manually merge tsdown.config.ts into vite.config.ts, see https://viteplus.dev/guide/migrate#tsdown
```

## `vpt print-file tsdown.config.ts`

```
import { defineConfig } from 'vite-plus/pack';

export default defineConfig({
  entry: 'src/index.ts',

  deps: { neverBundle: ['peer'], alwaysBundle: ['inline'] },
  dts: {
    dtsOnly: true,

    tsc: { build: true, incremental: true, eager: false, newContext: true, vue: { extensions: ['.vue'] }, parallel: false },
  },
});
```

## `vpt print-file vite.config.ts`

```
import tsdownConfig from './tsdown.config.js';

import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    "*": "vp check --fix"
  },
  pack: tsdownConfig,
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
});
```

## `vpt print-file build.mjs`

```
import { buildWithConfigs, resolveUserConfig } from 'vite-plus/pack';

async function build() {
  const deps = new Set();
  const configs = await resolveUserConfig({ entry: ['src/index.ts'], dts: false }, {}, deps);
  return buildWithConfigs(configs, deps, build);
}

await build();
```

## `vp install --ignore-scripts`


## `node build.mjs`

Use the two integration functions that moved to tsdown/internal in 1.0.

```
ℹ entry: src/index.ts
ℹ Build start
ℹ dist/index.mjs  <size> kB │ gzip: <size> kB
ℹ 1 files, total: <size> kB
✔ Build complete in <duration>
```

## `vpt print-file dist/index.mjs`

```
// src/index.ts
function hello(name) {
        return `Hello, ${name}!`;
}
export { hello };
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `vpt print-file tsdown.config.ts`

```
import { defineConfig } from 'vite-plus/pack';

export default defineConfig({
  entry: 'src/index.ts',

  deps: { neverBundle: ['peer'], alwaysBundle: ['inline'] },
  dts: {
    dtsOnly: true,

    tsc: { build: true, incremental: true, eager: false, newContext: true, vue: { extensions: ['.vue'] }, parallel: false },
  },
});
```
