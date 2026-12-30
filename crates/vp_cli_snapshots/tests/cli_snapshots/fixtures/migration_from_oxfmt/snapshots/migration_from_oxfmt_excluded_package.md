# migration_from_oxfmt_excluded_package

Migration does not edit packages outside the workspace, so they keep `oxfmt` and its imports.

## `vpt write-file pnpm-workspace.yaml 'packages: ['\''packages/*'\'', '\'''\!'packages/fixtures'\'']
'`


## `vpt write-file packages/app/package.json '{ "name": "app", "devDependencies": { "oxfmt": "^0.83.0" } }
'`


## `vpt cp format.js packages/app/format.js`


## `vpt write-file packages/fixtures/package.json '{ "name": "fixtures", "devDependencies": { "oxfmt": "^0.83.0" } }
'`


## `vpt cp format.js packages/fixtures/format.js`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 3 files had imports rewritten
```

## `vpt print-file packages/app/package.json`

```
{"name":"app","devDependencies":{"vite-plus":"catalog:"}}
```

## `vpt print-file packages/app/format.js`

```
import { format } from "vite-plus/fmt";

export async function formatSource(source) {
  return (await format("source.js", source)).code;
}
```

## `vpt print-file packages/fixtures/package.json`

```
{ "name": "fixtures", "devDependencies": { "oxfmt": "^0.83.0" } }
```

## `vpt print-file packages/fixtures/format.js`

```
import { format } from "oxfmt";

export async function formatSource(source) {
  return (await format("source.js", source)).code;
}
```
