# migration_merge_jsonc_line_comment

A trailing JSONC comment must not hide the next Vite setting.

## `vpt write-file vite.config.ts 'export default { base: "/app/" };'`


## `vpt rm .oxfmtrc.json`


## `vpt write-file .oxfmtrc.jsonc '{"semi": false} // project convention'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied
```

## `vpt grep-file vite.config.ts 'fmt: {"semi": false}, // project convention'`

```
vite.config.ts: found "fmt: {\"semi\": false}, // project convention"
```

## `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e 'import config from '\''./vite.config.ts'\''; console.log(config.fmt.semi, config.base)'`

```
false /app/
```

## `vpt stat-file .oxfmtrc.jsonc --assert missing`

```
.oxfmtrc.jsonc: missing
```
