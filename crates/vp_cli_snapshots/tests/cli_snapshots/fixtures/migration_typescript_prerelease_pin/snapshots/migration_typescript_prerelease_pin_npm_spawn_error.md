# migration_typescript_prerelease_pin_npm_spawn_error

If the reinstall cannot start, restore the previous compiler and report the spawn error.

## `vpt write-file node_modules/typescript/package.json '{"name":"typescript","version":"7.1.0-beta"}'`


## `node check-spawn-error.mjs`


## `vpt print-file node_modules/typescript/package.json`

```
{"name":"typescript","version":"7.1.0-beta"}
```

## `vpt stat-file node_modules/.vite-plus-migrate-stale-typescript --assert missing`

```
node_modules/.vite-plus-migrate-stale-typescript: missing
```
