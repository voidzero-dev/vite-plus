# dotenv_vite_one_process

Each config of a process has its own env: two builds at the same time, and the tests after a global setup that builds.

## `vp install --ignore-scripts`


## `vpt write-file .env 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vpt write-file .env.staging 'VITE_API_URL=https://staging.example.com
'`


## `vpt write-file .env.production 'VITE_API_URL=https://prod.example.com
'`


## `vpt write-file .env.test 'VITE_API_URL=https://test.example.com
'`


## `vpt write-file index.html '<'\!'doctype html>
<html>
  <head>
    <title>%VITE_API_URL%</title>
  </head>
  <body>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
'`


## `vpt write-file src/main.ts 'import { ENV } from '\''varlock/env'\'';

document.body.textContent = '\''env: '\'' + ENV.VITE_API_URL + '\'', client: '\'' + import.meta.env.VITE_API_URL;
'`


## `vpt write-file src/env.test.ts 'import { ENV } from '\''varlock/env'\'';
import { expect, test } from '\''vite-plus/test'\'';

test('\''has the env of the tests'\'', () => {
  expect([ENV.VITE_API_URL, process.env.VITE_API_URL]).toEqual(['\''https://test.example.com'\'', '\''https://test.example.com'\'']);
});
'`


## `vpt write-file setup.ts 'import { build } from '\''vite-plus'\'';

export default async () => {
  await Promise.all(
    ['\''staging'\'', '\''production'\''].map((mode) => build({ mode, logLevel: '\''warn'\'', build: { outDir: '\''dist/'\'' + mode } })),
  );
};
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  build: {
    modulePreload: { polyfill: false },
    rolldownOptions: { output: { entryFileNames: '\''assets/[name].js'\'' } },
  },
  test: { globalSetup: '\''./setup.ts'\'' },
});
'`


## `vp test run`

the global setup builds for staging and for production, and the tests have the values of .env.test

```

 RUN  <version> <workspace>

 ✓ src/env.test.ts (1 test) <duration>
   ✓ has the env of the tests <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt grep-file dist/staging/assets/index.js 'env: https://staging.example.com, client: https://staging.example.com'`

```
dist/staging/assets/index.js: found "env: https://staging.example.com, client: https://staging.example.com"
```

## `vpt grep-file dist/staging/index.html <title>https://staging.example.com</title>`

```
dist/staging/index.html: found "<title>https://staging.example.com</title>"
```

## `vpt grep-file dist/production/assets/index.js 'env: https://prod.example.com, client: https://prod.example.com'`

```
dist/production/assets/index.js: found "env: https://prod.example.com, client: https://prod.example.com"
```

## `vpt grep-file dist/production/index.html <title>https://prod.example.com</title>`

```
dist/production/index.html: found "<title>https://prod.example.com</title>"
```
