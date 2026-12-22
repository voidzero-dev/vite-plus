# dotenv_vite_build

vp build with a .env.schema: public values reach client code, sensitive ones do not.

## `vp install --ignore-scripts`


## `vpt write-file .env 'VITE_SECRET_TOKEN=vite-secret-1234567890
STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vp build`

the sensitive VITE_SECRET_TOKEN is removed from import.meta.env, with a warning

```
Removed VITE_SECRET_TOKEN from import.meta.env, because varlock treats VITE_SECRET_TOKEN as sensitive. Mark an item whose value is not a secret `@public` in .env.schema, or set `@defaultSensitive=inferFromPrefix('VITE_')` in its header. Read a secret in server code only, through `ENV` from varlock/env.
✓ 9 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js https://api.example.com`

the public value is inlined

```
dist/assets/index.js: found "https://api.example.com"
```

## `vpt grep-file dist/assets/index.js 5199`

ENV inlines a public item without the VITE_ prefix too

```
dist/assets/index.js: found "5199"
```

## `vpt grep-file dist/assets/index.js vite-secret-1234567890`

the sensitive value is not

**Exit code:** 1

```
dist/assets/index.js: missing "vite-secret-1234567890"
pattern not found
```

## `vpt write-file src/main.ts 'document.body.textContent = '\''sk_test_1234567890abcdef'\'';
'`


## `vp build`

a sensitive value in the client output fails the build

**Exit code:** 1

```
Removed VITE_SECRET_TOKEN from import.meta.env, because varlock treats VITE_SECRET_TOKEN as sensitive. Mark an item whose value is not a secret `@public` in .env.schema, or set `@defaultSensitive=inferFromPrefix('VITE_')` in its header. Read a secret in server code only, through `ENV` from varlock/env.
✓ 4 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✗ Build failed in <duration>
error during build:
  Build failed with 1 error:

  [plugin vite-plus:dotenv-scan-build-output]
  Error: The client output has the values of sensitive env items:
    STRIPE_SECRET_KEY: dist/assets/index.js:1:111
  Read a secret in server code only. If a value is not a secret, such as a host name, mark its item `@public` in .env.schema. To turn this check off, set `dotenv.scanBuildOutput: false` in vite.config.ts.
    errors: [Getter/Setter]
  }
```

## `vpt write-file .env 'VITE_API_URL=not-a-url
'`


## `vp build`

an invalid env config fails the build

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❌ VITE_API_URL*
   └ "not-a-url"
   - Invalid URL
❓ STRIPE_SECRET_KEY*  🔐sensitive
   └ undefined
   - Value is required but is currently empty

[varlock] ⚠️ config is invalid — fix the error(s) above to continue

error during build:
  Plugin: vite-plus:dotenv
  [Error: The env config failed validation, so nothing was built. Fix the varlock errors above, or set `dotenv.schema: false` in vite.config.ts. If a server gets the value of STRIPE_SECRET_KEY when it starts, mark the item `@dynamic=boot`. The build then accepts a missing value.] {
    plugin: 'vite-plus:dotenv',
    hook: 'config'
  }
```

## `vpt write-file .env 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vpt write-file src/main.ts 'import { ENV } from '\''varlock/env'\'';

document.body.textContent = ENV.VITE_API_URL;
'`


## `vpt write-file .env.production 'VITE_API_URL=https://prod.example.com
'`


## `vp build`

without @currentEnv, the Vite mode selects .env.production

```
✓ 9 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js https://prod.example.com`

ENV has its value

```
dist/assets/index.js: found "https://prod.example.com"
```

## `vpt write-file src/main.ts 'new Worker(new URL('\''./worker.ts'\'', import.meta.url), { type: '\''module'\'' });
'`


## `vpt write-file src/worker.ts 'import { ENV } from '\''varlock/env'\'';

postMessage(ENV.VITE_API_URL);
'`


## `vp build`

a web worker that reads ENV

```
✓ 4 modules transformed.
computing gzip size...
dist/index.html        <size> kB │ gzip: <size> kB
dist/assets/worker.js  <size> kB
dist/assets/index.js   <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/worker.js https://prod.example.com`

the worker has the value too

```
dist/assets/worker.js: found "https://prod.example.com"
```

## `vpt rm .env.production`


## `vpt write-file .env 'VITE_SECRET_TOKEN=vite-secret-1234567890
STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vpt write-file index.html '<'\!'doctype html>
<html>
  <head>
    <meta name="token" content="%VITE_SECRET_TOKEN%" />
  </head>
  <body>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
'`


## `vp build`

HTML that reads a removed sensitive key fails the build

**Exit code:** 1

```
Removed VITE_SECRET_TOKEN from import.meta.env, because varlock treats VITE_SECRET_TOKEN as sensitive. Mark an item whose value is not a secret `@public` in .env.schema, or set `@defaultSensitive=inferFromPrefix('VITE_')` in its header. Read a secret in server code only, through `ENV` from varlock/env.
✓ 1 modules transformed.
✗ Build failed in <duration>
error during build:
  Build failed with 1 error:

  [plugin vite:build-html] <workspace>/index.html
  Error: /index.html has %VITE_SECRET_TOKEN%, but varlock treats VITE_SECRET_TOKEN as sensitive. Mark an item whose value is not a secret `@public` in .env.schema, or set `@defaultSensitive=inferFromPrefix('VITE_')` in its header. Read a secret in server code only, through `ENV` from varlock/env.
    errors: [Getter/Setter]
  }
```
