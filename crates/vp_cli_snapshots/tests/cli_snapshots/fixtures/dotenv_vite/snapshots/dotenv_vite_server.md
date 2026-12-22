# dotenv_vite_server

Server code reads the values when it starts, and `vp dotenv exec` gives it the env. A build can leave a value to the start of the server.

## `vp install --ignore-scripts`


## `vpt write-file .env.production 'VITE_API_URL=https://prod.example.com
STRIPE_SECRET_KEY=sk_live_1234567890abcdef
'`


## `vpt write-file src/server.ts 'import { ENV } from '\''varlock/env'\'';

console.log(ENV.VITE_API_URL, ENV.STRIPE_SECRET_KEY.length);
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  build: { rolldownOptions: { output: { entryFileNames: '\''[name].js'\'' } } },
  run: { tasks: { start: { command: '\''vp dotenv exec --env production -- node dist/server.js'\'' } } },
});
'`


## `vp build --ssr src/server.ts`

the Vite mode selects .env.production

```
.env.production sets STRIPE_SECRET_KEY, which server code reads at run time. A server loads that file only when it starts with `vp dotenv exec --env production`, or when .env.schema selects the environment with `@currentEnv`.
✓ 3 modules transformed.
computing gzip size...
dist/server.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/server.js sk_live_1234567890abcdef`

the build does not have the sensitive value

**Exit code:** 1

```
dist/server.js: missing "sk_live_1234567890abcdef"
pattern not found
```

## `vp dotenv exec --env production -- node dist/server.js`

the server gets it at run time

```
https://prod.example.com 24
```

## `vp run start`

the same as a task

```
$ vp dotenv exec --env production -- node dist/server.js ⊘ cache disabled
https://prod.example.com 24
```

## `vp run start`

the task runs again, because its env can change

```
$ vp dotenv exec --env production -- node dist/server.js ⊘ cache disabled
https://prod.example.com 24
```

## `vp dotenv exec --env production -- vp build --ssr src/server.ts`

a Vite command below `vp dotenv exec` uses the same env

```
.env.production sets STRIPE_SECRET_KEY, which server code reads at run time. A server loads that file only when it starts with `vp dotenv exec --env production`, or when .env.schema selects the environment with `@currentEnv`.
✓ 3 modules transformed.
computing gzip size...
dist/server.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt rm .env.production`


## `vp build --ssr src/server.ts`

a build without the secret of the server

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❓ STRIPE_SECRET_KEY*  🔐sensitive
   └ undefined
   - Value is required but is currently empty

[varlock] ⚠️ config is invalid — fix the error(s) above to continue

error during build:
  Plugin: vite-plus:dotenv
  [Error: The env config failed validation, so nothing was built. Fix the varlock errors above, or set `dotenv.schema: false` in vite.config.ts. If a server gets the value of STRIPE_SECRET_KEY when it starts, mark the item `@dynamic=boot`. The build then accepts a missing value, but no other item can use the item in its value.] {
    plugin: 'vite-plus:dotenv',
    hook: 'config'
  }
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# ---

# @type=url
VITE_API_URL=https://api.example.com

# @required @dynamic=boot @type=string(startsWith=sk_)
STRIPE_SECRET_KEY=
'`


## `vp build --ssr src/server.ts`

with @dynamic=boot, the build does not need the value

```
✓ 3 modules transformed.
computing gzip size...
dist/server.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vp dotenv exec -- node dist/server.js`

the server does

**Exit code:** 1

```

🚨🚨🚨  Configuration is currently invalid  🚨🚨🚨

❓ STRIPE_SECRET_KEY*  🔐sensitive  ⏱boot
   └ undefined
   - Value is required but is currently empty
     STRIPE_SECRET_KEY is @dynamic=boot: it is set on each instance at process start. Set it in your environment to run locally, or give it a default in the schema.

💥 [varlock] Invalid env vars: STRIPE_SECRET_KEY 💥
```

## `STRIPE_SECRET_KEY=sk_test_1234567890abcdef vp dotenv exec -- node dist/server.js`

the platform sets it

```
https://api.example.com 24
```
