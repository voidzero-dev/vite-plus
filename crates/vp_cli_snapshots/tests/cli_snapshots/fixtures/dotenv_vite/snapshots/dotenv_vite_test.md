# dotenv_vite_test

vp test with a .env.schema: an invalid env config stops the tests, and each run has its own values.

## `vp install --ignore-scripts`


## `vp test run`

the required STRIPE_SECRET_KEY has no value

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❓ STRIPE_SECRET_KEY*  🔐sensitive
   └ undefined
   - Value is required but is currently empty

[varlock] ⚠️ config is invalid — fix the error(s) above to continue

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯ Startup Error ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯
[Error: The env config failed validation, so the tests did not run. Fix the varlock errors above, or set `dotenv.schema: false` in vite.config.ts.] {
  plugin: 'vite-plus:dotenv',
  hook: 'configureVitest'
}
```

## `vpt write-file .env 'STRIPE_SECRET_KEY=sk_test_1234567890abcdef
'`


## `vp test run`

the test reads the resolved value

```

 RUN  <version> <workspace>

 ✓ src/env.test.ts (1 test) <duration>
   ✓ reads the value that varlock resolved <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt write-file src/url.test.ts 'import { ENV } from '\''varlock/env'\'';
import { expect, test } from '\''vite-plus/test'\'';

test('\''reads the value of this run'\'', () => {
  expect(ENV.VITE_API_URL).toBe(process.env.EXPECTED_URL);
});
'`


## `VITE_API_URL=https://one.example.com EXPECTED_URL=https://one.example.com vp test run src/url.test.ts`

a value from the shell

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (1 test) <duration>
   ✓ reads the value of this run <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `VITE_API_URL=https://two.example.com EXPECTED_URL=https://two.example.com vp test run src/url.test.ts`

the module cache of Vitest does not keep the value of the last run

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (1 test) <duration>
   ✓ reads the value of this run <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  test: { env: { VITE_API_URL: '\''https://three.example.com'\'', EXPECTED_URL: '\''https://three.example.com'\'' } },
});
'`


## `vp test run src/url.test.ts`

test.env in vite.config.ts overrides the env files

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (1 test) <duration>
   ✓ reads the value of this run <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  test: { env: { VITE_API_URL: '\''not-a-url'\'' } },
});
'`


## `vp test run src/url.test.ts`

varlock validates it

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❌ VITE_API_URL*
   └ "not-a-url"  🟡 process.env
   - Invalid URL

[varlock] ⚠️ config is invalid — fix the error(s) above to continue

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯ Startup Error ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯
[Error: The env config failed validation, so the tests did not run. Fix the varlock errors above, or set `dotenv.schema: false` in vite.config.ts.] {
  plugin: 'vite-plus:dotenv',
  hook: 'configureVitest'
}
```

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

# @type=url
VITE_API_URL=https://api.example.com

# @optional
VITE_LABEL=default
'`


## `vpt write-file .env.test 'VITE_API_URL=https://three.example.com
VITE_LABEL=
'`


## `vpt write-file setup.ts 'export default () => {
  process.env.VITE_API_URL = '\''https://setup.example.com'\'';
};
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  test: {
    globalSetup: '\''./setup.ts'\'',
    env: { VITE_API_URL: '\''https://three.example.com'\'', VITE_LABEL: '\'''\'' },
  },
});
'`


## `vpt write-file src/url.test.ts 'import { ENV } from '\''varlock/env'\'';
import { expect, test } from '\''vite-plus/test'\'';

test.each([ENV, process.env, import.meta.env])('\''has the values of test.env'\'', (env) => {
  expect([env.VITE_API_URL, env.VITE_LABEL]).toEqual(['\''https://three.example.com'\'', '\'''\'']);
});
'`


## `vp test run src/url.test.ts`

test.env also decides with the texts of .env.test: over the global setup, and over the default

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (3 tests) <duration>
   ✓ has the values of test.env <duration>
   ✓ has the values of test.env <duration>
   ✓ has the values of test.env <duration>

 Test Files  1 passed (1)
      Tests  3 passed (3)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

API_HOST=api.example.com

# @type=url
VITE_API_URL=

# @required
VITE_LABEL=default
'`


## `vpt write-file .env.test 'VITE_API_URL=https://$API_HOST/v1
VITE_LABEL=
'`


## `vpt write-file vite.config.ts 'import { defineConfig, loadEnv } from '\''vite-plus'\'';

export default defineConfig(({ mode }) => ({
  test: { env: loadEnv(mode, process.cwd()) },
}));
'`


## `vpt write-file src/url.test.ts 'import { ENV } from '\''varlock/env'\'';
import { expect, test } from '\''vite-plus/test'\'';

test.each([ENV, process.env, import.meta.env])('\''has the values of varlock'\'', (env) => {
  expect([env.VITE_API_URL, env.VITE_LABEL]).toEqual(['\''https://api.example.com/v1'\'', '\''default'\'']);
});
'`


## `vp test run src/url.test.ts`

a result of loadEnv in test.env leaves a reference and an empty line to varlock

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (3 tests) <duration>
   ✓ has the values of varlock <duration>
   ✓ has the values of varlock <duration>
   ✓ has the values of varlock <duration>

 Test Files  1 passed (1)
      Tests  3 passed (3)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt write-file .env.schema '# @defaultSensitive=false
# ---

VITE_FLAG=true

# @type=array
VITE_TAGS=
'`


## `vpt write-file .env.test 'VITE_FLAG=false
VITE_TAGS=[a, b]
'`


## `vpt write-file vite.config.ts 'import { defineConfig, loadEnv } from '\''vite-plus'\'';

export default defineConfig(({ mode }) => ({
  test: { env: { ...loadEnv(mode, process.cwd()), TZ: '\''UTC'\'' } },
}));
'`


## `vpt write-file src/url.test.ts 'import { ENV } from '\''varlock/env'\'';
import { expect, test } from '\''vite-plus/test'\'';

test('\''has the values and the types of varlock'\'', () => {
  // The transform puts `ENV.<name>` into the code.
  expect(['\''VITE_FLAG'\'', '\''VITE_TAGS'\''].map((name) => Reflect.get(ENV, name))).toEqual([false, ['\''a'\'', '\''b'\'']]);
  expect([ENV.VITE_FLAG, ENV.VITE_TAGS]).toEqual([false, ['\''a'\'', '\''b'\'']]);
  expect(process.env.VITE_FLAG).toBe('\''false'\'');
});
'`


## `vp test run src/url.test.ts`

a spread of it in test.env keeps the types of the env file

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (1 test) <duration>
   ✓ has the values and the types of varlock <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `vpt write-file vite.config.ts 'import { defineConfig, loadEnv } from '\''vite-plus'\'';

export default defineConfig(({ mode }) => ({
  test: { env: loadEnv(mode, process.cwd(), '\'''\'') },
}));
'`


## `vpt write-file .env.development 'VITE_TAGS=[dev]
'`


## `vp dotenv exec --env development -- vp test run src/url.test.ts`

a result with all variables also has the env of the command above, but the tests have their own

```

 RUN  <version> <workspace>

 ✓ src/url.test.ts (1 test) <duration>
   ✓ has the values and the types of varlock <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Start at  <time>
   Duration  <duration> (<timing>)
```
