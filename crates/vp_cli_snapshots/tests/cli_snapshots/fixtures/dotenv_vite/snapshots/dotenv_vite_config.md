# dotenv_vite_config

What vite.config.ts does with the env: it reads ENV after varlock/auto-load, sets a variable of the schema itself, or copies the env files into process.env.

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

## `vpt write-file .env.production 'VITE_APP_VERSION=1.2.3-$OUT_DIR
'`


## `vpt write-file vite.config.ts 'import { defineConfig, loadEnv } from '\''vite-plus'\'';

export default defineConfig(({ mode }) => {
  Object.assign(process.env, loadEnv(mode, process.cwd(), '\'''\''));
  return {
    build: {
      modulePreload: { polyfill: false },
      rolldownOptions: { output: { entryFileNames: '\''assets/[name].js'\'' } },
    },
  };
});
'`


## `vp build`

loadEnv reads the files without the schema, so it finds no value for $OUT_DIR

```
✓ 9 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js 'env: 1.2.3-build, client: 1.2.3-build'`

the app has the value that varlock resolved

```
dist/assets/index.js: found "env: 1.2.3-build, client: 1.2.3-build"
```
