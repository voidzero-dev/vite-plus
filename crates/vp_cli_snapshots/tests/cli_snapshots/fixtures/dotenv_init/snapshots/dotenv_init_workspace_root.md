# dotenv_init_workspace_root

vp dotenv init at the root of a pnpm workspace whose package.json does not list varlock: pnpm refuses a root dependency without -w.

## `vp install --ignore-scripts`


## `vpt write-file .env.example 'PORT=3000
'`


## `vp dotenv init`

init adds varlock with -w, then writes the schema

```
Adding varlock to the project dependencies (`vp add -w "varlock@^1.26.0"`).
✓ Lockfile passes supply-chain policies (verified <duration> ago)
Lockfile is up to date, resolution step is skipped
Already up to date

dependencies:
 varlock 1.26.0

Done in <duration> using pnpm <version>
pass: Created .env.schema with 1 item from .env.example
  public           PORT
  changed          env.d.ts, vite.config.ts
varlock masks only the values of sensitive items in logs.
No env file here sets PORT, so the app now gets its value in .env.schema.
.env.schema takes the place of .env.example, which you can delete.
A package of this workspace loads this schema when its own .env.schema imports it with `@import`, or when the `envDir` of its Vite config is this directory.
pass: Found no errors in 1 config item (1 has a value), loaded from .env.schema
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
Start the server with `vp dotenv exec -- <command>`, which gives it the values.
```

## `vpt print-file package.json`

the root package lists varlock

```
{
  "name": "dotenv-init-workspace",
  "private": true,
  "packageManager": "pnpm@11.24.0",
  "dependencies": {
    "varlock": "^1.26.0"
  }
}
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=false @defaultDynamic=true
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# @type=port
PORT=3000
```

## `vpt rm vite.config.ts .env.schema`


## `vpt write-file index.html '<script type="module" src="/src/main.ts"></script>
'`


## `vp dotenv init`

the root is also an app, and without a Vite config its commands do not load the schema

```
pass: Created .env.schema with 1 item from .env.example
  public, dynamic  PORT
Server code reads public dynamic items at run time. Client code cannot read them.
No env file here sets PORT, so the app now gets its value in .env.schema.
.env.schema takes the place of .env.example, which you can delete.
A package of this workspace loads this schema when its own .env.schema imports it with `@import`, or when the `envDir` of its Vite config is this directory.
warn: `vp dev`, `vp build`, `vp preview`, and `vp test` do not load this schema, because this project has no Vite config. Add a vite.config.ts that exports `defineConfig({})` from `vite-plus`. Then run `vp dotenv init` again.
pass: Found no errors in 1 config item (1 has a value), loaded from .env.schema
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```
