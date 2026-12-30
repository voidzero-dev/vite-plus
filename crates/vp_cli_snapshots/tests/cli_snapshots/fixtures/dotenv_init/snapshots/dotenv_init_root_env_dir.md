# dotenv_init_root_env_dir

vp dotenv init at the root of a workspace, which is the envDir of two apps: the report has the parts of the setup that each app does not have.

## `vpt rm apps/web/.env.schema apps/web/.env`


## `vpt write-file package.json '{
  "name": "dotenv-init-workspace",
  "private": true,
  "dependencies": {
    "varlock": "1.26.0"
  },
  "packageManager": "pnpm@11.24.0"
}
'`


## `vp install --ignore-scripts`


## `vpt write-file .env 'VITE_API_URL=https://api.example.com
'`


## `vpt write-file apps/web/src/main.ts 'console.log(import.meta.env.VITE_WEB_ONLY);
'`


## `vpt write-file apps/web/vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({ envDir: '\''../..'\'' });
'`


## `vpt write-file apps/web/tsconfig.json '{ "compilerOptions": { "strict": true } }
'`


## `vpt write-file apps/vendor/package.json '{ "name": "vendor", "private": true, "dependencies": { "next": "16.0.0" } }
'`


## `vpt write-file apps/vendor/src/main.ts 'console.log(import.meta.env.VITE_VENDOR_ONLY);
'`


## `vpt write-file apps/vendor/vite.config.ts 'import { defineConfig } from '\''vite'\'';

export default defineConfig({ envDir: '\''../..'\'' });
'`


## `vp dotenv init`

varlock never looks in a directory with the name vendor

```
pass: Created .env.schema with 2 items from .env and the source code
  public           VITE_API_URL, VITE_WEB_ONLY
  changed          env.d.ts, vite.config.ts
varlock does not look for variables in apps/vendor. Add those that only the code there reads to .env.schema.
The `envDir` of apps/web/vite.config.ts is this directory, so the Vite commands there load this schema.
warn: Set `include` to ["**/*", "../../env.d.ts"] in apps/web/tsconfig.json, so that TypeScript has the types of `ENV`. Without an `include`, it does not look at that file.
warn: Next.js in apps/vendor does not read the Vite config, so it does not load this schema. Add a .env.schema there with `# @import(../../)`, then start it with `vp dotenv exec -- next dev`, or add @varlock/nextjs-integration.
warn: `vp dev`, `vp build`, `vp preview`, and `vp test` do not load this schema, because apps/vendor/vite.config.ts gets `defineConfig` from `vite`. Import it from `vite-plus` instead (`vp migrate` does that). Then run `vp dotenv init` again.
pass: Found no errors in 2 config items (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------

# @type=url
VITE_API_URL=

VITE_WEB_ONLY=
```
