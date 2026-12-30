# dotenv_vite_one_process

Each config of a process has its own env: two builds at the same time, a build of a CommonJS package without a schema, and the tests after a global setup that builds.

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


## `vpt write-file docs/package.json '{ "name": "docs", "private": true }
'`


## `vpt write-file docs/vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  dotenv: { schema: false },
  build: { modulePreload: { polyfill: false }, rolldownOptions: { output: { entryFileNames: '\''[name].js'\'' } } },
});
'`


## `vpt write-file docs/.env 'VITE_API_URL=https://docs.example.com
'`


## `vpt write-file docs/index.html '<title>%VITE_API_URL%</title>
<script type="module" src="/main.js"></script>
'`


## `vpt write-file docs/main.js 'document.body.textContent = '\''docs: '\'' + import.meta.env.VITE_API_URL;
'`


## `vpt write-file setup.ts 'import { build } from '\''vite-plus'\'';

export default async () => {
  await Promise.all(
    ['\''staging'\'', '\''production'\''].map((mode) => build({ mode, logLevel: '\''warn'\'', build: { outDir: '\''dist/'\'' + mode } })),
  );
  await build({ root: '\''docs'\'', logLevel: '\''warn'\'' });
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

## `vpt grep-file docs/dist/index.js 'docs: https://docs.example.com'`

the config of this package loads the CommonJS build of Vite+

```
docs/dist/index.js: found "docs: https://docs.example.com"
```

## `vpt grep-file docs/dist/index.html <title>https://docs.example.com</title>`

```
docs/dist/index.html: found "<title>https://docs.example.com</title>"
```

## `vpt write-file shop/package.json '{ "name": "shop", "private": true }
'`


## `vpt write-file shop/vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({});
'`


## `vpt write-file shop/.env.schema '# @defaultSensitive=false
# ---
VITE_SHOP_URL=https://shop.example.com
'`


## `vpt write-file shop/index.html '<title>%VITE_SHOP_URL%</title>
'`


## `vpt write-file src/shop.test.ts 'import { build } from '\''vite-plus'\'';
import { test } from '\''vite-plus/test'\'';

test('\''builds the shop'\'', async () => {
  await build({ root: '\''shop'\'', logLevel: '\''warn'\'' });
});
'`


## `vp test run src/shop.test.ts --pool vmForks`

a test in this pool builds a CommonJS package with a schema

```

 RUN  <version> <workspace>

 ✓ src/shop.test.ts (1 test) <duration>
   ✓ builds the shop <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt grep-file shop/dist/index.html <title>https://shop.example.com</title>`

```
shop/dist/index.html: found "<title>https://shop.example.com</title>"
```

## `vpt write-file setup.ts 'export default () => {
  console.log('\''the setup of the root config has an env:'\'', '\''__VARLOCK_ENV'\'' in process.env);
};
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ test: { globalSetup: '\''./setup.ts'\'', projects: ['\''docs'\''] } });
'`


## `vpt write-file docs/env.test.ts 'import { expect, test } from '\''vite-plus/test'\'';

test('\''has the env file of the docs'\'', () => {
  expect(import.meta.env.VITE_API_URL).toBe('\''https://docs.example.com'\'');
});
'`


## `vp test run`

a global setup of the root config, when no project uses the schema

```

 RUN  <version> <workspace>

the setup of the root config has an env: false
 ✓  docs  env.test.ts (1 test) <duration>
   ✓ has the env file of the docs <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```
