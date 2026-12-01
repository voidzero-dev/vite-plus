# migration_pnpm_missing_peer_metadata

A clean checkout drops both direct Vitest and its Vite peer once the installed library proves it needs neither.

## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt print-file package.json`

```
{
  "name": "missing-peer-metadata",
  "private": true,
  "type": "module",
  "devDependencies": {
    "library": "file:./library",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.33.0"
}
```

## `node --input-type=module -e 'import pkg from '\''./package.json'\'' with { type: '\''json'\'' }; import assert from '\''node:assert/strict'\''; assert.deepEqual(Object.keys(pkg.devDependencies).sort(), ['\''library'\'', '\''vite-plus'\'']);'`

```
```

## `pnpm install --frozen-lockfile --ignore-scripts`


## `vpt write-file .pnpmfile.cjs 'require('\''node:fs'\'').writeFileSync(require('\''node:path'\'').join(__dirname, '\''install-requested'\''), '\''install'\'');
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file install-requested --assert missing`

```
install-requested: missing
```
