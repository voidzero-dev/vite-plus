# dotenv_init_app_below_package

vp dotenv init in an app next to a server, with one package.json above both: the Vite config and the tsconfigs of the app decide, and the types hide no module of it.

## `vp install --ignore-scripts`


## `vpt write-file client/index.html '<script type="module" src="/src/main.ts"></script>
'`


## `vpt write-file client/.env 'APP_TITLE=Shop
API_TOKEN=sk_test_1234567890abcdef
'`


## `vpt write-file client/vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ envPrefix: '\''APP_'\'' });
'`


## `vpt write-file client/env/index.ts 'export const title: string = import.meta.env.APP_TITLE;
'`


## `vpt write-file client/src/main.ts 'import { title } from '\''../env'\'';

document.title = title;
'`


## `vpt write-file client/tsconfig.json '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.vitest.json" }] }
'`


## `vpt write-file client/tsconfig.app.json '{ "include": ["src", "env"], "exclude": ["src/**/__tests__/*"] }
'`


## `vpt write-file client/tsconfig.vitest.json '{ "extends": "./tsconfig.app.json", "include": ["src/**/__tests__/*"], "exclude": [] }
'`


## `cd server/client && vp dotenv init`

```
pass: Created .env.schema with 2 items from .env
  public           APP_TITLE
  sensitive        API_TOKEN
  changed          env.varlock.d.ts, tsconfig.app.json, tsconfig.vitest.json
varlock writes the types to env.varlock.d.ts, because an import of ./env finds an env.d.ts before env/index.ts.
`vp fmt` and `vp check` format env.varlock.d.ts, which varlock writes in its own format. To leave it out, set `fmt.ignorePatterns` to ['client/env.varlock.d.ts'] in a new ../vite.config.ts.
pass: Found no errors in 2 config items (2 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file client/.env.schema`

APP_ is the prefix of the app

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('APP_')
# @generateTsTypes(path=env.varlock.d.ts, importMetaEnv=none)
# ----------

APP_TITLE=

# @sensitive
API_TOKEN=
```

## `vpt print-file client/tsconfig.app.json`

```
{ "include": ["src", "env", "env.varlock.d.ts"], "exclude": ["src/**/__tests__/*"] }
```

## `vpt print-file client/tsconfig.vitest.json`

```
{ "extends": "./tsconfig.app.json", "include": ["src/**/__tests__/*", "env.varlock.d.ts"], "exclude": [] }
```

## `vp build client --logLevel warn`

the value of APP_TITLE is public, so the build goes on

```
```

## `vpt write-file client/.env.schema '# @defaultSensitive=inferFromPrefix('\''APP_'\'')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ---

APP_TITLE=

API_TOKEN=
'`


## `cd server/client && vp dotenv init`

a schema whose types hide the module

```
pass: Kept .env.schema, and set up the project for its types
  changed          env.d.ts, tsconfig.app.json, tsconfig.vitest.json
`vp fmt` and `vp check` format env.d.ts, which varlock writes in its own format. To leave it out, set `fmt.ignorePatterns` to ['client/env.d.ts'] in a new ../vite.config.ts.
warn: TypeScript finds env.d.ts before env/index.ts for the same import. Change the `path` of the types in .env.schema to env.varlock.d.ts, and delete env.d.ts.
Run `vp dotenv check` to validate the values.
```
