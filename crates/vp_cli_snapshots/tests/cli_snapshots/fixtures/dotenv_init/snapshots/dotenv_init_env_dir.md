# dotenv_init_env_dir

vp dotenv init in an app whose config sets envDir: the schema belongs next to the env files, and the files of the project get the setup.

## `vp install --ignore-scripts`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ envDir: '\''env'\'' });
'`


## `vpt mkdir env`


## `vpt write-file env/.env 'VITE_API_URL=https://api.example.com
'`


## `vpt write-file src/main.ts 'console.log(import.meta.env.VITE_API_URL, import.meta.env.VITE_CODE_ONLY, process.env.SERVER_NAME);
'`


## `vp dotenv init`

init names the directory to use

**Exit code:** 1

```
error: vite.config.ts reads its env files from env, so the Vite commands look for .env.schema there. Run `vp dotenv init` in that directory.
```

## `vpt write-file .env.schema '# example env variable injected by `varlock init` ⚠️ DELETE THIS ITEM'\!' ⚠️
# @required @sensitive @example="example value"
EXAMPLE_ITEM="delete me'\!'"
'`


## `vp dotenv init`

a draft of varlock init in the root changes nothing

**Exit code:** 1

```
error: vite.config.ts reads its env files from env, so the Vite commands look for .env.schema there. Move the draft of `varlock init` there, then run `vp dotenv init` in that directory.
```

## `cd shop/env && vp dotenv init`

the Vite commands would load that draft in place of a schema here

**Exit code:** 1

```
error: ../.env.schema is a draft of `varlock init`, and the Vite commands load it in place of a schema here. Move it here, then run `vp dotenv init` again.
```

## `vpt rm .env.schema`


## `cd shop/env && vp dotenv init`

the schema also has the names that only the code of the app has

```
pass: Created .env.schema with 3 items from .env and the source code
  public           VITE_API_URL, VITE_CODE_ONLY
  unclear          SERVER_NAME
  changed          env.d.ts, ../tsconfig.json, ../vite.config.ts
Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.
pass: Found no errors in 3 config items (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file env/.env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# @type=url
VITE_API_URL=

SERVER_NAME=

VITE_CODE_ONLY=
```

## `vpt print-file tsconfig.json`

```
{
  "compilerOptions": { "strict": true, "skipLibCheck": true },
  "include": ["src", "env/env.d.ts"]
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({ fmt: { ignorePatterns: ['env/env.d.ts'] }, envDir: 'env' });
```
