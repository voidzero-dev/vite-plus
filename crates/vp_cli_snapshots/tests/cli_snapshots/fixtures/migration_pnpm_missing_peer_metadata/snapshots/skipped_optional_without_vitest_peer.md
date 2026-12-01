# skipped_optional_without_vitest_peer

An optional library unavailable on the current platform does not keep the speculative Vitest and Vite declarations after installation.

## `vpt write-file library/package.json '{"name":"library","version":"1.0.0","os":["unsupported-test-platform"]}
'`


## `vpt write-file package.json '{"name":"skipped-optional","private":true,"packageManager":"pnpm@10.33.0","devDependencies":{"vite-plus":"latest","vitest":"5.1.1"},"optionalDependencies":{"library":"file:./library"}}
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file node_modules/library --assert missing`

```
node_modules/library: missing
```

## `pnpm install --frozen-lockfile --ignore-scripts`


## `vpt print-file package.json`

```
{
  "name": "skipped-optional",
  "private": true,
  "devDependencies": {
    "vite-plus": "catalog:"
  },
  "optionalDependencies": {
    "library": "file:./library"
  },
  "packageManager": "pnpm@10.33.0"
}
```
