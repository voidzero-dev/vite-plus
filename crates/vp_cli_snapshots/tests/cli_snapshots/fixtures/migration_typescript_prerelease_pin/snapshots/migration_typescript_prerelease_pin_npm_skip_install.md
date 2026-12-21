# migration_typescript_prerelease_pin_npm_skip_install

A preview upgrade still configures the registry bridge when installation is skipped, without removing the installed compiler.

## `vpt write-file node_modules/typescript/package.json '{"name":"typescript","version":"7.1.0-beta"}'`


## `vp migrate --no-interactive --no-hooks`


## `vpt grep-file .npmrc registry=https://registry-bridge.viteplus.dev/`

```
.npmrc: found "registry=https://registry-bridge.viteplus.dev/"
```

## `vpt print-file node_modules/typescript/package.json`

```
{"name":"typescript","version":"7.1.0-beta"}
```
