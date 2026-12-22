# dotenv_init_vite_types

vp dotenv init on a config that must satisfy the UserConfig of vite, which has no fmt: the config stays, and init says why.

## `vp install --ignore-scripts`


## `vpt write-file vite.config.ts 'import type { UserConfig } from '\''vite'\'';

export default {
  plugins: [],
} satisfies UserConfig;
'`


## `vp dotenv init`

a new `fmt` key would be a type error in a project that does not load the types of vite-plus

```
pass: Created .env.schema with 4 items from .env, .env.production, and the source code
  public           VITE_API_URL, NODE_ENV
  public, dynamic  HOST
  sensitive        DATABASE_URL
  changed          env.varlock.d.ts, tsconfig.app.json
Server code reads public dynamic items at run time. Client code cannot read them.
Kept your env.d.ts: varlock writes the types to env.varlock.d.ts.
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: `vp dev`, `vp build`, `vp preview`, and `vp test` do not load this schema, because vite.config.ts exports its config without `defineConfig`. Pass the config to `defineConfig` from `vite-plus` and export the result. Then run `vp dotenv init` again.
pass: Found no errors in 4 config items (3 have a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file vite.config.ts`

unchanged

```
import type { UserConfig } from 'vite';

export default {
  plugins: [],
} satisfies UserConfig;
```

## `vpt write-file vite.config.ts 'import type { UserConfig } from '\''vite-plus'\'';

export default {
  plugins: [],
} satisfies UserConfig;
'`


## `vp dotenv init`

with the type of vite-plus, init adds the pattern

```
pass: Kept .env.schema, and set up the project for its types
  changed          vite.config.ts
The Vite commands load .env.production in the Vite mode of the same name. The `vp dotenv` commands load it with `--env`, as in `vp dotenv check --env production`.
warn: `vp dev`, `vp build`, `vp preview`, and `vp test` do not load this schema, because vite.config.ts exports its config without `defineConfig`. Pass the config to `defineConfig` from `vite-plus` and export the result. Then run `vp dotenv init` again.
Run `vp dotenv check` to validate the values.
```

## `vpt print-file vite.config.ts`

```
import type { UserConfig } from 'vite-plus';

export default {
  fmt: { ignorePatterns: ['env.varlock.d.ts'] },
  plugins: [],
} satisfies UserConfig;
```
