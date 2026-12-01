# migration_pnpm_missing_peer_metadata

A clean checkout supplies Vite immediately. A subsequent migration drops redundant Vitest, keeps Vite, and then leaves the lockfile and installation alone.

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
    "vite": "catalog:",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  },
  "packageManager": "pnpm@10.33.0"
}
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
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.33.0"
}
```

## `vpt cp pnpm-lock.yaml lockfile.before`


## `pnpm install --frozen-lockfile --ignore-scripts`


## `vpt write-file .pnpmfile.cjs 'require('\''node:fs'\'').writeFileSync(require('\''node:path'\'').join(__dirname, '\''install-requested'\''), '\''install'\'');
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file install-requested --assert missing`

```
install-requested: missing
```

## `node -e 'const fs = require('\''node:fs'\''); require('\''node:assert/strict'\'').deepEqual(fs.readFileSync('\''pnpm-lock.yaml'\''), fs.readFileSync('\''lockfile.before'\''));'`

```
```
