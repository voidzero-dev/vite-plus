# dotenv_vite_server

Server code reads the values when it starts, and `vp dotenv exec` gives it the env.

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
This build loads .env.production for the Vite mode "production". A server that starts with `vp dotenv exec` loads it only with `--env production`, or when .env.schema selects the environment with `@currentEnv`.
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
This build loads .env.production for the Vite mode "production". A server that starts with `vp dotenv exec` loads it only with `--env production`, or when .env.schema selects the environment with `@currentEnv`.
✓ 3 modules transformed.
computing gzip size...
dist/server.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```
