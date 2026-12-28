# dotenv_init_workspace_package

vp dotenv init in a workspace package with a schema: the formatter reads the root config, so init adds the types file there.

## `vp install --ignore-scripts`


## `cd workspace/apps/web && vp dotenv init`

```
pass: Kept .env.schema, and set up the project for its types
  changed          env.d.ts, tsconfig.json, ../../vite.config.ts
Run `vp dotenv check` to validate the values.
```

## `vpt print-file apps/web/tsconfig.json`

```
{
  "include": ["src", "env.d.ts"]
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { ignorePatterns: ['apps/web/env.d.ts'], singleQuote: true },
});
```

## `vpt print-file apps/web/vite.config.ts`

unchanged

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  plugins: [],
});
```

## `vp fmt --check`

the root settings apply to the package, and the generated types file is ignored

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 6 files using <n> threads.
```

## `cd workspace/apps/web && vp dotenv init`

the setup is done

```
pass: Kept .env.schema, and set up the project for its types
Run `vp dotenv check` to validate the values.
```

## `vpt mkdir shared`


## `vpt write-file shared/.env.schema '# @defaultSensitive=false
# ---

API_URL=https://example.com
'`


## `vpt write-file apps/web/.env.schema '# @import(../../shared/)
# @generateTsTypes(path=env.shared.d.ts, importMetaEnv=none)
# ---
'`


## `cd workspace/apps/web && vp dotenv init`

a schema that has only the items of another one

```
pass: Kept .env.schema, and set up the project for its types
  changed          env.shared.d.ts, tsconfig.json, ../../vite.config.ts
Run `vp dotenv check` to validate the values.
```

## `vpt print-file vite.config.ts`

the new types file is in the root config too

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { ignorePatterns: ['apps/web/env.d.ts', 'apps/web/env.shared.d.ts'], singleQuote: true },
});
```

## `vpt write-file apps/web/.env.schema '# @import(../../shared/)
# @generateTsTypes(path=../../shared/env.d.ts, importMetaEnv=none)
# ---
'`


## `cd workspace/apps/web && vp dotenv init`

the types have no use in a directory from which TypeScript does not find varlock

```
pass: Kept .env.schema
  changed          ../../shared/env.d.ts, ../../vite.config.ts
.env.schema writes no types for `ENV` in this directory. To get them, add `# @generateTsTypes(path=env.d.ts, importMetaEnv=none)` to its header, then run `vp dotenv init` again.
Run `vp dotenv check` to validate the values.
```
