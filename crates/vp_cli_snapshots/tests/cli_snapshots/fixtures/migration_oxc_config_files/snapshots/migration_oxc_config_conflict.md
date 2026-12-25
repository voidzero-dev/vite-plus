# migration_oxc_config_conflict

Oxlint and Oxfmt reject a directory with two configs, and migration cannot tell which one to use. It stops before it changes a file.

## `vpt write-file .oxlintrc.json '{ "rules": { "eqeqeq": "error" } }
'`


## `vpt write-file pnpm-workspace.yaml 'packages: ['\''packages/*'\'']
'`


## `vpt write-file packages/app/package.json '{ "name": "app" }
'`


## `vpt write-file packages/app/.oxfmtrc.jsonc '{}
'`


## `vpt write-file packages/app/oxfmt.config.mts 'export default {}
'`


## `vp migrate --no-interactive`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

■ Found more than one config for the same tool in a directory:
    - .: .oxlintrc.json, oxlint.config.ts
    - packages/app: .oxfmtrc.jsonc, oxfmt.config.mts
Keep one config in each directory, then re-run `vp migrate`. No project files were changed.
```

## `vpt stat-file .oxlintrc.json --assert file`

```
.oxlintrc.json: file
```

## `vpt stat-file vite.config.ts --assert missing`

```
vite.config.ts: missing
```

## `vpt print-file package.json`

```
{
  "name": "migration-oxc-config-files",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@12.11.2",
  "scripts": {
    "format": "oxfmt --config oxfmt.config.ts --check src",
    "lint": "oxlint -c oxlint.config.ts src"
  },
  "devDependencies": {
    "oxfmt": "latest",
    "oxlint": "latest"
  }
}
```
