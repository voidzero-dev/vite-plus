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
✓ 3 modules transformed.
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
RolldownError: `varlock scan` failed on dist: it found sensitive values from the env config, or it could not load the config. See its output above. To skip this check, set `dotenv.scanBuildOutput: false` in vite.config.ts.
  errors: [Getter/Setter]
}
```
