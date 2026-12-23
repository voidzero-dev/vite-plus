# migration_not_supported_electron_vite5

## `vpt write-file node_modules/vite/package.json '{"name":"vite","version":"7.3.7"}'`

stub the installed vite so migrate reads a supported version offline


## `vpt write-file node_modules/electron-vite/package.json '{"name":"electron-vite","version":"5.0.0"}'`

stub the installed electron-vite so migrate reads the unsupported version offline


## `vp migrate --no-interactive`

migration should fail because electron-vite version is not supported

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

■ ✘ electron-vite@5.0.0 in package.json is not supported by auto migration
● Please upgrade electron-vite to version >=6.0.0 first
Vite+ cannot automatically migrate this project yet.
```

## `vpt print-file package.json`

check package.json is not updated

```
{
  "devDependencies": {
    "electron-vite": "^5.0.0",
    "vite": "^7.0.0"
  },
  "packageManager": "pnpm@10.33.2"
}
```
