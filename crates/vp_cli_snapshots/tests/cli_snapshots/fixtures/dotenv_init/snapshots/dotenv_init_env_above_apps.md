# dotenv_init_env_above_apps

vp dotenv init in the envDir of two apps without a package.json above them: each app gets varlock, and its own file with the types.

## `cd app && vp install --ignore-scripts`


## `cd shop && vp install --ignore-scripts`


## `vpt replace-file-content app/package.json dependencies devDependencies`


## `vpt write-file app/vite.config.ts 'import { defineConfig } from "vite-plus";

export default defineConfig({
  envDir: "..",
});
'`


## `vpt write-file shop/vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  envDir: '\''..'\'',
  fmt: { singleQuote: true },
});
'`


## `vpt rm app/.env app/.env.production shop/.env shop/.env.example shop/.env.production`


## `vpt write-file .env 'VITE_API_URL=https://api.example.com
'`


## `vp dotenv init`

```
Moved varlock from `devDependencies` to `dependencies` in app/package.json, because built server code imports it at run time.
Already up to date

Done in <duration> using pnpm <version>
pass: Created .env.schema with 2 items from .env and the source code
  public           VITE_API_URL, NODE_ENV
  changed          app/env.varlock.d.ts, shop/env.d.ts, app/tsconfig.app.json, shop/tsconfig.json, app/vite.config.ts, shop/vite.config.ts
Kept your app/env.d.ts: varlock writes the types to app/env.varlock.d.ts.
The `envDir` of app/vite.config.ts and shop/vite.config.ts is this directory, so the Vite commands there load this schema.
pass: Found no errors in 2 config items (1 has a value), loaded from .env.schema, .env
Review .env.schema. Items without a value there are optional. Mark those that the app needs `@required`, so that `vp dotenv check` finds a missing value.
```

## `vpt print-file .env.schema`

```
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=app/env.varlock.d.ts, importMetaEnv=none)
# @generateTsTypes(path=shop/env.d.ts, importMetaEnv=none)
# ----------

# @type=url
VITE_API_URL=

# @public
NODE_ENV=
```

## `vpt print-file app/env.d.ts`

unchanged

```
/// <reference types="vite/client" />
```

## `vpt print-file app/tsconfig.app.json shop/tsconfig.json`

```
{
  "include": ["env.d.ts", "src/**/*", "src/**/*.vue", "env.varlock.d.ts"],
  "compilerOptions": {
    "strict": true
  }
}
{
  "compilerOptions": { "strict": true, "skipLibCheck": true },
  "include": ["src", "env.d.ts"]
}
```

## `vpt print-file app/vite.config.ts shop/vite.config.ts`

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: { ignorePatterns: ["env.varlock.d.ts"] },
  envDir: "..",
});
import { defineConfig } from 'vite-plus';

export default defineConfig({
  envDir: '..',
  fmt: { ignorePatterns: ['env.d.ts'], singleQuote: true },
});
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# ---

VITE_API_URL=
'`


## `vp dotenv init`

a schema without types for ENV

```
pass: Kept .env.schema
.env.schema writes no types for `ENV`. To get them, add `# @generateTsTypes(path=app/env.varlock.d.ts, importMetaEnv=none)` and `# @generateTsTypes(path=shop/env.d.ts, importMetaEnv=none)` to its header, then run `vp dotenv init` again.
Run `vp dotenv check` to validate the values.
```

## `vpt write-file .env.schema '# @defaultSensitive=inferFromPrefix('\''VITE_'\'')
# @generateTsTypes(path=env.d.ts)
# ---

VITE_API_URL=
'`


## `vp dotenv init`

the types that varlock init sets up here have no use: TypeScript finds varlock only from the apps

```
pass: Kept .env.schema
  changed          env.d.ts
.env.schema writes no types for `ENV` in app and shop. To get them, add `# @generateTsTypes(path=app/env.varlock.d.ts, importMetaEnv=none)` and `# @generateTsTypes(path=shop/env.d.ts, importMetaEnv=none)` to its header, then run `vp dotenv init` again.
`vp fmt` and `vp check` format env.d.ts, which varlock writes in its own format. To leave it out, set `fmt.ignorePatterns` to ['env.d.ts'] in a new vite.config.ts.
Run `vp dotenv check` to validate the values.
```

## `vpt print-file app/tsconfig.app.json shop/tsconfig.json`

unchanged

```
{
  "include": ["env.d.ts", "src/**/*", "src/**/*.vue", "env.varlock.d.ts"],
  "compilerOptions": {
    "strict": true
  }
}
{
  "compilerOptions": { "strict": true, "skipLibCheck": true },
  "include": ["src", "env.d.ts"]
}
```
