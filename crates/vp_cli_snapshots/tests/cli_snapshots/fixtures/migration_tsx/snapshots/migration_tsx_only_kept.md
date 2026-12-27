# migration_tsx_only_kept

No script can move to vpx, but the reasons are still reported.

## `vpt rm scripts/release.ts`


## `vpt write-file lib/package.json '{ "type": "commonjs" }'`


## `vpt write-file lib/config.js 'module.exports = { port: 3000, host: '\''x'\'' };
'`


## `vpt write-file lib/names.ts 'import { host } from '\''./config'\'';
console.log(host);
'`


## `vpt json-edit package.json scripts '{ "names": "tsx lib/names.ts" }'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor --strict`

--strict fails on the warning

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

● tsx scripts detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
! Warnings:
  - Kept tsx in package.json scripts "names": `lib/names.ts` imports `host` from `./config`, a CommonJS module in which Node.js does not find that name, and `vpx` runs the importing file as an ES module; import the default export and read `host` from it.
  - Kept the tsx devDependency in package.json: `scripts` in package.json still uses tsx.
```

## `vpt print-file package.json`

the script and the tsx devDependency stay

```
{
  "devDependencies": {
    "tsx": "file:.fixture/tsx",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "name": "migration-tsx",
  "scripts": {
    "names": "tsx lib/names.ts"
  },
  "type": "module"
}
```
