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


## `vp dotenv init --no-interactive`

init does not run varlock codegen, which would replace env.d.ts, and names the decorator to change

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
warn: env.d.ts is your own file, but .env.schema writes the ENV types to it, so any command that loads the schema, such as `vp dev`, `vp build`, or `vp dotenv check`, replaces it. Change the `path` of that `@generateTsTypes(...)` in .env.schema to env.varlock.d.ts, then run `vp dotenv init` again.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. `vp build` stops when its mode has env files that varlock does not load. To load it, add `# @currentEnv=$APP_ENV` to the header and a `@public` `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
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


## `vp dotenv init --no-interactive`

init cannot read a path that a function returns, so it writes no file

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
warn: `vp dotenv init` cannot read the `path` of `@generateTsTypes(...)` in .env.schema, because it is not a plain value, so it cannot tell which file varlock writes. It did not run `varlock codegen`, which could replace a file of yours, and did not set up the types file. Any command that loads the schema, such as `vp dev` or `vp dotenv check`, writes the file. Use a plain `path`, then run `vp dotenv init` again.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. `vp build` stops when its mode has env files that varlock does not load. To load it, add `# @currentEnv=$APP_ENV` to the header and a `@public` `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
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


## `vp dotenv init --no-interactive`

with the path that init named, it writes and sets up both types files

```
🧙 Hello and welcome to Varlock 🔒🔥Agent mode enabled: running init non-interactively with deterministic defaults.
It looks like you already have a .env.schema file 🎉
This init helper is meant to help you get a new project set up.
If you need to make changes to your schema or values, you can update your files directly.
See more docs at https://varlock.dev/guides/schema
Added types/env.d.ts to the `include` of tsconfig.app.json, so TypeScript applies the ENV types.
Added types/env.d.ts to `fmt.ignorePatterns` in vite.config.ts, because varlock rewrites it on every load.
Added env.varlock.d.ts to the `include` of tsconfig.app.json, so TypeScript applies the ENV types.
Added env.varlock.d.ts to `fmt.ignorePatterns` in vite.config.ts, because varlock rewrites it on every load.
warn: varlock does not load .env.production, because .env.schema has no @currentEnv, and the Vite mode does not select a varlock environment. `vp build` stops when its mode has env files that varlock does not load. To load it, add `# @currentEnv=$APP_ENV` to the header and a `@public` `APP_ENV` item to the schema, and set the variable, as in `APP_ENV=production vp build`.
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
