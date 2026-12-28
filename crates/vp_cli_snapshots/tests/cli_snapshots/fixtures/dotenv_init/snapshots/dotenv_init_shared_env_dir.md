# dotenv_init_shared_env_dir

vp dotenv init in the envDir of an app in another package: the schema has the names that the code of the app reads, and the app gets the types.

## `vp install --ignore-scripts`


## `vpt rm apps/web/.env.schema apps/web/.env`


## `vpt mkdir apps/web/src`


## `vpt mkdir env`


## `vpt write-file env/.env 'VITE_API_URL=https://api.example.com
'`


## `vpt write-file apps/web/src/main.ts 'console.log(import.meta.env.VITE_API_URL, import.meta.env.VITE_CODE_ONLY);
'`


## `vpt write-file apps/web/vite.config.ts 'import { envDir } from '\''./env-dir.ts'\'';
import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ envDir });
'`


## `cd workspace/env && vp dotenv init`

init cannot tell that this directory is the envDir of the app

```
Adding varlock to the project dependencies (`vp add -w "varlock@^1.26.0"`).
✓ Lockfile passes supply-chain policies (verified <duration> ago)
Lockfile is up to date, resolution step is skipped
Already up to date

dependencies:
 varlock 1.26.0

Done in <duration> using pnpm <version>
pass: Created .env.schema with 1 item from .env
  public           VITE_API_URL
  changed          env.d.ts, ../vite.config.ts
`vp dotenv init` cannot read the `envDir` of ../apps/web/vite.config.ts. If it is this directory, add the variables that only the code there reads to .env.schema.
A package of this workspace loads this schema when its own .env.schema imports it with `@import`, or when the `envDir` of its Vite config is this directory.
pass: Found no errors in 1 config item (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt rm env/.env.schema`


## `vpt write-file apps/web/vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ envDir: '\''../../env'\'' });
'`


## `vpt replace-file-content apps/web/package.json dependencies devDependencies`


## `cd workspace/env && vp dotenv init`

the root has varlock now, but a production installation of the app alone would not have it

```
Moved varlock from `devDependencies` to `dependencies` in ../apps/web/package.json, because built server code imports it at run time.
Scope: all 2 workspace projects
✓ Lockfile passes supply-chain policies (5 entries in <duration>)

Done in <duration> using pnpm <version>
pass: Created .env.schema with 2 items from .env and the source code
  public           VITE_API_URL, VITE_CODE_ONLY
  changed          env.d.ts, ../apps/web/tsconfig.json
The `envDir` of ../apps/web/vite.config.ts is this directory, so the Vite commands there load this schema.
pass: Found no errors in 2 config items (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file apps/web/package.json`

```
{
  "name": "web",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vp build"
  },
  "dependencies": {
    "varlock": "1.26.0"
  }
}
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

VITE_CODE_ONLY=
```

## `vpt print-file apps/web/tsconfig.json`

```
{
  "include": ["src", "../../env/env.d.ts"]
}
```
