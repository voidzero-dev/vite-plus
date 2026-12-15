# migration_merge_jsonc_invalid

Keep the standalone config when inserting it would produce invalid TypeScript.

## `vpt write-file vite.config.ts 'export default { base: "/app/" };'`


## `vpt rm .oxfmtrc.json`


## `vpt write-file .oxfmtrc.jsonc '{"semi": }'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
! Warnings:
  - Failed to merge .oxfmtrc.jsonc into vite.config.ts: Error: Unexpected token
```

## `vpt grep-file vite.config.ts 'fmt: {}'`

```
vite.config.ts: found "fmt: {}"
```

## `vpt print-file .oxfmtrc.jsonc`

```
{"semi": }
```
