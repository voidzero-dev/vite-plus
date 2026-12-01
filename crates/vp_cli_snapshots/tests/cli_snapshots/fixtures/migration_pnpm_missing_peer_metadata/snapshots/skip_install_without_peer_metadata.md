# skip_install_without_peer_metadata

When installation is skipped and the library's peer requirements are unknown, the manifest supplies both Vitest and Vite for the caller's install.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vpt print-file package.json`

```
{
  "name": "missing-peer-metadata",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@10.33.0",
  "devDependencies": {
    "library": "file:./library",
    "vite": "catalog:",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  }
}
```
