# dotenv_init_several_outputs

vp dotenv init on a schema with two types decorators: varlock writes the output of each one, and the second names the env.d.ts of the app.

## `vp install --ignore-scripts`


## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @generateTsTypes(path=types/env.d.ts)
# @generateTsTypes(path=env.d.ts)
# ---

# @type=url
VITE_API_URL=https://example.com
'`


## `vp dotenv init`

init does not run varlock codegen, which would replace env.d.ts, and names the decorator to change

```
pass: Kept .env.schema
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: env.d.ts is your own file, but .env.schema writes the types to it, so each command that loads the schema replaces it. Change the `path` of `@generateTsTypes(...)` to env.varlock.d.ts, then run `vp dotenv init` again.
```

## `vpt print-file env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```

## `vpt stat-file types/env.d.ts`

the other output is not written

```
types/env.d.ts: missing
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @generateTsTypes(path=types/env.d.ts)
# @generateTsTypes(path=concat('\''env'\'', '\''.d.ts'\''))
# ---

# @type=url
VITE_API_URL=https://example.com
'`


## `vp dotenv init`

init cannot read a path that a function returns, so it writes no file

```
pass: Kept .env.schema
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: `vp dotenv init` cannot read the `path` of `@generateTsTypes(...)` in .env.schema, so it did not write that file, which can be one of yours. Use a plain `path`, then run `vp dotenv init` again.
```

## `vpt print-file env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @generateTsTypes(path=types/env.d.ts)
# @generateTsTypes(path=env.varlock.d.ts)
# ---

# @type=url
VITE_API_URL=https://example.com
'`


## `vp dotenv init`

with the path that init named, it writes and sets up both types files

```
pass: Kept .env.schema, and set up the project for its types
  changed          types/env.d.ts, env.varlock.d.ts, tsconfig.app.json, vite.config.ts
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```

## `vpt print-file env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```

## `vpt print-file tsconfig.app.json`

```
{
  "include": ["env.d.ts", "src/**/*", "src/**/*.vue", "types/env.d.ts", "env.varlock.d.ts"],
  "compilerOptions": {
    "strict": true
  }
}
```
