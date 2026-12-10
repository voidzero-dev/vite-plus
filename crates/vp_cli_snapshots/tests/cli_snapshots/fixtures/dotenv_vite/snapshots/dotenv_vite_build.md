# dotenv_vite_build

vp build with a .env.schema: public values reach client code, sensitive ones do not.

## `vp install --ignore-scripts`


## `vpt write-file .env 'VITE_SECRET_TOKEN=vite-secret-1234567890
STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vp build`

the sensitive VITE_SECRET_TOKEN is removed from import.meta.env, with a warning

```
Removed values that varlock treats as sensitive from import.meta.env: VITE_SECRET_TOKEN. A variable is sensitive when the schema marks it @sensitive, or when the schema does not declare it. Declare public VITE_* variables in .env.schema, and read sensitive ones in server code through ENV from varlock/env.
✓ 8 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✅ No sensitive values found in plaintext. (scanned 2 files)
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
Removed values that varlock treats as sensitive from import.meta.env: VITE_SECRET_TOKEN. A variable is sensitive when the schema marks it @sensitive, or when the schema does not declare it. Declare public VITE_* variables in .env.schema, and read sensitive ones in server code through ENV from varlock/env.
✓ 3 modules transformed.
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

🚨 Found 1 sensitive value(s) in plaintext across 1 file(s):

  dist/assets/index.js:1:28 STRIPE_SECRET_KEY
    document.body.textContent=`sk▒▒▒▒▒`;

✗ Build failed in <duration>
error during build:
  Build failed with 1 error:

  [plugin vite-plus:dotenv-scan-build-output]
  RolldownError: `varlock scan` failed on dist: it found sensitive values from the env config, or it could not load the config. See its output above. If a reported value is not a secret, such as a host name, mark its item `@public` in .env.schema. To skip this check, set `dotenv.scanBuildOutput: false` in vite.config.ts.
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

[varlock] config is invalid — cannot proceed with build
```

## `vpt write-file .env 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vpt write-file src/main.ts 'import { ENV } from '\''varlock/env'\'';

document.body.textContent = ENV.VITE_API_URL;
'`


## `vpt write-file .env.production 'VITE_API_URL=https://prod.example.com
'`


## `vp build`

without @currentEnv, varlock does not load .env.production, so the build stops

**Exit code:** 1

```
error during build:
  Plugin: vite-plus:dotenv-mode-files
  [Error: The build stopped: Vite mode "production" has .env.production, but varlock does not load it, because .env.schema has no @currentEnv. Vite would still read it for import.meta.env, so the build would mix values that varlock did not validate with the values that ENV has. To load it, add `# @currentEnv=$APP_ENV` to the .env.schema header and a `@public` `APP_ENV` item to the schema, and run `APP_ENV=production vp build`. To build without varlock, set `dotenv.schema: false` in vite.config.ts.] {
    plugin: 'vite-plus:dotenv-mode-files',
    hook: 'config'
  }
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
Removed values that varlock treats as sensitive from import.meta.env: VITE_SECRET_TOKEN. A variable is sensitive when the schema marks it @sensitive, or when the schema does not declare it. Declare public VITE_* variables in .env.schema, and read sensitive ones in server code through ENV from varlock/env.
✓ 1 modules transformed.
✗ Build failed in <duration>
error during build:
  Build failed with 1 error:

  [plugin vite:build-html] <workspace>/index.html
  Error: index.html reads %VITE_SECRET_TOKEN%, which Vite+ removed from import.meta.env (see the warning above), so the page would get the value anyway. Mark a value that is not a secret `@public` in .env.schema, or remove it from index.html.
    errors: [Getter/Setter]
  }
```
