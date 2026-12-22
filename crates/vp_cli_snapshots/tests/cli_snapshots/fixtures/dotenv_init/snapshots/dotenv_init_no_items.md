# dotenv_init_no_items

vp dotenv init in a package without env files, whose code reads no variable: the schema has only its header, and the check does not pretend to check something.

## `vp install --ignore-scripts`


## `vpt rm apps/web/.env apps/web/.env.schema`


## `cd workspace/apps/web && vp dotenv init`

```
pass: Created .env.schema without items, because no env file and no code has a variable
Add your variables to it, then run `vp dotenv init` again, which writes their types.
```

## `vpt print-file apps/web/.env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------
```

## `cd workspace/apps/web && vp dotenv check`

```
🚨 No config items defined in <workspace>/workspace/apps/web

Add items to your .env.schema file to get started.
```

## `cd workspace/apps/web && vp dotenv init`

a second run says the same

```
pass: Kept .env.schema, which has no items
Add your variables to it, then run `vp dotenv init` again, which writes their types.
```
