# dotenv_vite_config

vite.config.ts reads ENV after varlock/auto-load, and sets a variable of the schema itself.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# ---

# @optional
VITE_APP_VERSION=

# @public
OUT_DIR=build
'`


## `vpt write-file src/main.ts 'import { ENV } from '\''varlock/env'\'';

document.body.textContent = '\''env: '\'' + ENV.VITE_APP_VERSION + '\'', client: '\'' + import.meta.env.VITE_APP_VERSION;
'`


## `vpt write-file vite.config.ts 'import '\''varlock/auto-load'\'';
import { ENV } from '\''varlock/env'\'';
import { defineConfig } from '\''vite-plus'\'';

process.env.VITE_APP_VERSION = '\''1.2.3'\'';

export default defineConfig({
  build: {
    outDir: ENV.OUT_DIR,
    modulePreload: { polyfill: false },
    rolldownOptions: { output: { entryFileNames: '\''assets/[name].js'\'' } },
  },
});
'`


## `vp build`

the value of ENV sets the output directory

```
✓ 9 modules transformed.
computing gzip size...
build/index.html       <size> kB │ gzip: <size> kB
build/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file build/assets/index.js 'env: 1.2.3, client: 1.2.3'`

the app has the value that the config set after the load

```
build/assets/index.js: found "env: 1.2.3, client: 1.2.3"
```
