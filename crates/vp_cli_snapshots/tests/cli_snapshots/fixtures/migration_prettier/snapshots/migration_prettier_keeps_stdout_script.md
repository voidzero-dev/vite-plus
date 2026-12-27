# migration_prettier_keeps_stdout_script

## `vpt json-edit package.json scripts.schema 'prettier src/schema.json > dist/schema.json'`


## `vp migrate --no-interactive --no-agent --no-hooks`

keep Prettier for a script that prints formatted code

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• Prettier migrated to Oxfmt
! Warnings:
  - Kept prettier and its config for package.json scripts "schema", because vp fmt does not support how it uses stdin or stdout.
```

## `vpt print-file package.json`

```
{
  "devDependencies": {
    "prettier": "^3.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-prettier",
  "scripts": {
    "build": "vp build",
    "dev": "vp dev",
    "format": "vp fmt .",
    "format:check": "vp fmt --check .",
    "format:ci": "vp fmt --no-error-on-unmatched-pattern --list-different .",
    "format:list": "vp fmt .",
    "generate": "node generate.js | vp fmt --stdin-filepath types.ts > src/types.ts",
    "schema": "prettier src/schema.json > dist/schema.json"
  }
}
```

## `vpt write-file src/schema.json '{"a":1}
'`


## `vpt mkdir dist`


## `vp run schema`


## `vpt print-file dist/schema.json src/schema.json`

the script writes formatted JSON and leaves its source alone

```
{ "a": 1 }
{"a":1}
```
