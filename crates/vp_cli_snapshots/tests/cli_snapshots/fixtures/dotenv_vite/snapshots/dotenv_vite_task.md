# dotenv_vite_task

A cached `vp run` task gets the variables of the schema from the shell, and a new value runs it again.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @currentEnv=$APP_ENV
# ---

# @public @type=enum(development, staging)
APP_ENV=development

# @type=url
VITE_API_URL=https://api.example.com

# @required
STRIPE_SECRET_KEY=
'`


## `vpt write-file .env.staging 'VITE_API_URL=https://staging.example.com
'`


## `vpt write-file src/main.ts 'import { ENV } from '\''varlock/env'\'';

document.body.textContent = ENV.VITE_API_URL;
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  build: {
    modulePreload: { polyfill: false },
    rolldownOptions: { output: { entryFileNames: '\''assets/[name].js'\'' } },
  },
  run: { tasks: { build: { command: '\''vp build'\'' } } },
});
'`


## `vp run build`

the task finds no STRIPE_SECRET_KEY, which the schema requires

**Exit code:** 1

```
$ vp build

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

## `STRIPE_SECRET_KEY=sk_test_1234567890abcdef vp run build`

the task gets the value of the shell

```
$ vp build
transforming...
✓ 9 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `STRIPE_SECRET_KEY=sk_test_1234567890abcdef vp run build`

the same values: a cache hit

```
$ vp build ◉ cache hit, replaying
transforming...
✓ 9 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>

---
vp run: cache hit, <duration> saved.
```

## `STRIPE_SECRET_KEY=sk_test_1234567890abcdef APP_ENV=staging vp run build`

another APP_ENV runs the task again

```
$ vp build ○ cache miss: env 'APP_ENV' added, executing
transforming...
✓ 9 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js https://staging.example.com`

the build has the value of .env.staging

```
dist/assets/index.js: found "https://staging.example.com"
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @currentEnv=$VARLOCK_ENV
# ---

# @type=url
VITE_API_URL=https://api.example.com
'`


## `vpt write-file .env.production 'VITE_API_URL=https://production.example.com
'`


## `GITHUB_ACTIONS=true GITHUB_REF=refs/heads/main GITHUB_RUN_ID=1 vp run build`

varlock finds `$VARLOCK_ENV` in the variables of the CI platform

```
$ vp build ○ cache miss: env 'APP_ENV' removed, executing
transforming...
✓ 9 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js https://production.example.com`

the main branch is the production environment

```
dist/assets/index.js: found "https://production.example.com"
```

## `GITHUB_ACTIONS=true GITHUB_REF=refs/heads/main GITHUB_RUN_ID=2 vp run build`

the next CI run of the branch: a cache hit

```
$ vp build ◉ cache hit, replaying
transforming...
✓ 9 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>

---
vp run: cache hit, <duration> saved.
```

## `GITHUB_ACTIONS=true GITHUB_REF=refs/heads/staging GITHUB_RUN_ID=3 vp run build`

another branch runs the task again

```
$ vp build ○ cache miss: env 'GITHUB_REF' changed, executing
The Vite mode is "production", but varlock does not load .env.production, because `@currentEnv=$VARLOCK_ENV` selects "staging". To select "production", run `VARLOCK_ENV=production vp build`.
transforming...
✓ 9 modules transformed.
rendering chunks...
computing gzip size...
dist/index.html       <size> kB │ gzip: <size> kB
dist/assets/index.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file dist/assets/index.js https://staging.example.com`

the build has the value of .env.staging again

```
dist/assets/index.js: found "https://staging.example.com"
```
