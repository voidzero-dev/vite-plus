# dotenv_init_workspace_package

vp dotenv init in a workspace package with a schema: the fmt setting belongs in the root config, so init prints it instead of editing a config.

## `vp install --ignore-scripts`


## `cd workspace/apps/web && vp dotenv init`

```
pass: Kept .env.schema, and set up the project for its types
  changed          env.d.ts, tsconfig.json
warn: Add 'apps/web/env.d.ts' to `fmt.ignorePatterns` in ../../vite.config.ts, because varlock writes that file in its own format.
Run `vp dotenv check` to validate the values.
```

## `vpt print-file apps/web/tsconfig.json`

```
{
  "include": ["src", "env.d.ts"]
}
```

## `vpt print-file vite.config.ts`

unchanged

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: { singleQuote: true },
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

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  fmt: { singleQuote: true, ignorePatterns: ['\''apps/web/env.d.ts'\''] },
});
'`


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
  changed          env.shared.d.ts, tsconfig.json
warn: Add 'apps/web/env.shared.d.ts' to `fmt.ignorePatterns` in ../../vite.config.ts, because varlock writes that file in its own format.
Run `vp dotenv check` to validate the values.
```
