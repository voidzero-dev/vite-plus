# dotenv_init_server

vp dotenv init in a server without client code: every item is public unless it looks like a secret, and dynamic, so no build puts it into the output.

## `vp install --ignore-scripts`


## `cd server/src && vp dotenv init`

a directory of the project is not the place for the schema

**Exit code:** 1

```
error: src has no package.json and no env files. Run `vp dotenv init` in <workspace>/server.
```

## `vpt write-file .env 'PORT=3000
API_TOKEN abcdef
'`


## `vp dotenv init`

an env file that varlock cannot read: init names the position, not the line, and creates no schema

**Exit code:** 1

```
error: varlock cannot read an env file, so Vite+ created no schema:
  .env:2:11: Expected "=" or [ \t] but "a" found.
```

## `vpt stat-file .env.schema`

```
.env.schema: missing
```

## `vpt write-file .env 'PORT=3000
API_TOKEN=abcdef-123456
'`


## `git init -q`


## `vp dotenv init`

the code also reads NODE_ENV, and Git does not ignore the secret in .env

```
pass: Created .env.schema with 3 items from .env and the source code
  sensitive        API_TOKEN
  public           PORT, NODE_ENV
  changed          env.d.ts
varlock masks only the values of sensitive items in logs.
`vp fmt` and `vp check` format env.d.ts, which varlock writes in its own format. To leave it out, set `fmt.ignorePatterns` to ['env.d.ts'] in a new vite.config.ts.
warn: Git does not ignore .env, which has the value of API_TOKEN. Add the file to .gitignore, or keep the value in a file that Git ignores. If a commit has it already, also run `git rm --cached .env`, and replace the secret.
pass: Found no errors in 3 config items (2 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
Start the server with `vp dotenv exec -- <command>`, which gives it the values.
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=false @defaultDynamic=true
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# @type=port
PORT=

# @sensitive
API_TOKEN=

NODE_ENV=
```

## `vp dotenv exec -- node src/main.js`

the server gets the values, and varlock masks the secret in piped output

```
undefined 3000 ab▒▒▒▒▒
```

## `vpt replace-file-content package.json '"varlock":' '"next": "16.0.0", "varlock":'`


## `vp dotenv init`

a framework that does not read the Vite config

```
pass: Kept .env.schema, and set up the project for its types
`vp fmt` and `vp check` format env.d.ts, which varlock writes in its own format. To leave it out, set `fmt.ignorePatterns` to ['env.d.ts'] in a new vite.config.ts.
warn: Each item of .env.schema without `@sensitive` is public (`@defaultSensitive=false`), so client code can read it. To make only `NEXT_PUBLIC_*` items public, set `@defaultSensitive=inferFromPrefix('NEXT_PUBLIC_')`.
warn: Next.js does not read the Vite config, so it does not load this schema. Start it with `vp dotenv exec -- next dev`, or add @varlock/nextjs-integration.
Run `vp dotenv check` to validate the values.
```
