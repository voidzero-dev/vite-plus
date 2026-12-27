# dotenv_init_oxfmt_config

vp dotenv init in an app with a config of Oxfmt itself, which oxfmt reads without Vite+: init names the entry for the types file and leaves the config unchanged.

## `vp install --ignore-scripts`


## `git init -q`


## `vpt write-file .gitignore 'node_modules
.env
.env.production
'`


## `vpt write-file .oxfmtrc.json '{ "semi": false }
'`


## `vp dotenv init`

vp fmt gets the entry in the Vite config, and a note names the one for oxfmt

```
pass: Created .env.schema with 4 items from .env, .env.production, and the source code
  public           VITE_API_URL, NODE_ENV
  public, dynamic  HOST
  sensitive        DATABASE_URL
  changed          env.varlock.d.ts, tsconfig.app.json, vite.config.ts
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
`oxfmt` reads .oxfmtrc.json in place of the Vite config. Make sure that `ignorePatterns` there also covers 'env.varlock.d.ts', because varlock writes that file in its own format.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
pass: Found no errors in 4 config items (3 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file .oxfmtrc.json`

unchanged

```
{ "semi": false }
```

## `vpt write-file .gitignore 'node_modules
.env
.env.production
env.varlock.d.ts
'`


## `vp dotenv init`

oxfmt skips a file that Git ignores, so there is no note

```
pass: Kept .env.schema, and set up the project for its types
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```

## `vpt write-file .gitignore 'node_modules
.env
.env.production
'`


## `vpt write-file .oxfmtrc.json '{ "semi": false, "ignorePatterns": ["env.varlock.d.ts"] }
'`


## `vp dotenv init`

with the entry, there is no note

```
pass: Kept .env.schema, and set up the project for its types
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```

## `vpt rm .oxfmtrc.json`


## `vpt write-file oxfmt.config.ts 'export default { semi: false };
'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

import oxfmtConfig from '\''./oxfmt.config.js'\'';

export default defineConfig({ fmt: oxfmtConfig });
'`


## `vp dotenv init`

vp fmt and oxfmt share this config, so one warning names it

```
pass: Kept .env.schema, and set up the project for its types
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: Make sure that `ignorePatterns` in oxfmt.config.ts covers 'env.varlock.d.ts', because varlock writes that file in its own format.
Run `vp dotenv check` to validate the values.
```

## `vpt write-file oxfmt.config.ts 'export default { semi: false, ignorePatterns: ['\''env.varlock.d.ts'\''] };
'`


## `vp dotenv init`

with the entry, there is no warning

```
pass: Kept .env.schema, and set up the project for its types
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```
