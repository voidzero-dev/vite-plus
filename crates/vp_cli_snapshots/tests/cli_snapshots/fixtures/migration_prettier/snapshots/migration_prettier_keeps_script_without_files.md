# migration_prettier_keeps_script_without_files

## `vpt json-edit package.json scripts.format:changed 'prettier $(git diff --cached --name-only) --write --list-different'`


## `vp migrate --no-interactive --no-agent --no-hooks`

keep Prettier for a script that formats the staged files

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
  - Kept prettier and its config for package.json scripts "format:changed", because vp fmt would format the whole project if it gets no files.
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
    "format:changed": "prettier $(git diff --cached --name-only) --write --list-different",
    "format:check": "vp fmt --check .",
    "format:ci": "vp fmt --no-error-on-unmatched-pattern --list-different .",
    "format:list": "vp fmt .",
    "generate": "node generate.js | vp fmt --stdin-filepath types.ts > src/types.ts"
  }
}
```

## `git init`


## `vpt write-file src/one.json '{"a":1}
'`


## `vpt write-file src/two.json '{"b":2}
'`


## `sh -c ''\!' vp run format:changed'`


## `vpt print-file src/one.json src/two.json`

with no staged files, the script fails and formats nothing

```
{"a":1}
{"b":2}
```

## `git add src/one.json`


## `vp run format:changed`


## `vpt print-file src/one.json src/two.json`

with one staged file, the script formats only that file

```
{ "a": 1 }
{"b":2}
```
