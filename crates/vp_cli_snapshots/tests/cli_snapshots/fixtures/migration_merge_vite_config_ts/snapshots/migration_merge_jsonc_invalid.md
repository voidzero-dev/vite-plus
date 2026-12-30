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
• 1 config update applied
! Warnings:
  - Kept oxfmt because `vp fmt` does not read .oxfmtrc.jsonc. Scripts that use it still run oxfmt. Move the settings to the `fmt` block of the Vite config in the same directory, then run `vp migrate` again.
  - Failed to merge .oxfmtrc.jsonc into vite.config.ts: Error: Unexpected token
  - Skipped git hooks setup because `vp check` would not read all Oxlint and Oxfmt settings. After you move them, run `vp migrate --hooks`.
```

## `vpt grep-file vite.config.ts 'fmt: {}'`

```
vite.config.ts: found "fmt: {}"
```

## `vpt print-file .oxfmtrc.jsonc`

```
{"semi": }
```
