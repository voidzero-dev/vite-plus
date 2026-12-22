# dotenv_init_vite_define_config

vp dotenv init in an app whose config uses defineConfig from vite: Vite+ adds no varlock integration there, so init says that the Vite commands do not load the schema.

## `vp install --ignore-scripts`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite'\'';

export default defineConfig({
  plugins: [],
});
'`


## `vp dotenv init`

the last warning names the import to change

```
pass: Created .env.schema with 4 items from .env, .env.production, and the source code
  public           VITE_API_URL, NODE_ENV
  public, dynamic  HOST
  sensitive        DATABASE_URL
  changed          env.varlock.d.ts, tsconfig.app.json
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: `vp dev`, `vp build`, `vp preview`, and `vp test` do not load this schema, because vite.config.ts gets `defineConfig` from `vite`. Import it from `vite-plus` instead (`vp migrate` does that). Then run `vp dotenv init` again.
pass: Found no errors in 4 config items (3 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  plugins: [],
});
'`


## `vp dotenv init`

with defineConfig from vite-plus, the warning is gone

```
pass: Kept .env.schema, and set up the project for its types
  changed          vite.config.ts
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
Run `vp dotenv check` to validate the values.
```
