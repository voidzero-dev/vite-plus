# command_init_inline_config_package_factory

The function of a package can set `fmt`, and its types can require the key. A default block before the spread can then fail the type check, so `--init` adds none.

## `vpt write-file node_modules/@app/config/package.json '{ "name": "@app/config", "type": "module", "exports": "./index.js" }
'`


## `vpt write-file node_modules/@app/config/index.js 'export default () => (process.env.CI ? { fmt: { printWidth: 120 } } : {});
'`


## `vpt write-file vite.config.ts 'import shared from '\''@app/config'\'';
import { defineConfig } from '\''vite-plus'\'';

export default defineConfig(() => ({ ...shared(), server: { port: 3000 } }));
'`


## `vp fmt --init`

```
Skipped initialization: another object in 'vite.config.ts' can also set 'fmt'. If that object does not set it, add 'fmt' after it.
```

## `vpt print-file vite.config.ts`

```
import shared from '@app/config';
import { defineConfig } from 'vite-plus';

export default defineConfig(() => ({ ...shared(), server: { port: 3000 } }));
```

## `vpt stat-file .oxfmtrc.json --assert missing`

```
.oxfmtrc.json: missing
```
