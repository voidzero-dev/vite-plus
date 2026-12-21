# migration_standalone_npm_skip_install

Skipping the reinstall must leave the existing Vite installation and its lock entry intact.

## `vpt write-file node_modules/vite/package.json '{"name":"vite","version":"7.3.5"}'`


## `vpt write-file package-lock.json '{"lockfileVersion":3,"packages":{"node_modules/vite":{"version":"7.3.5"}}}'`


## `vp migrate --no-interactive --no-hooks --no-agent`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
```

## `vpt print-file node_modules/vite/package.json`

```
{"name":"vite","version":"7.3.5"}
```

## `vpt print-file package-lock.json`

```
{"lockfileVersion":3,"packages":{"node_modules/vite":{"version":"7.3.5"}}}
```
