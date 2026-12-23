# unsupported_dev_engines_package_manager

## `vpt write-file package.json '{"private":true,"devEngines":{"runtime":{"name":"node","version":"22.23.4"},"packageManager":{"name":"vlt","version":"1.0.0"}}}'`


## `npm --version`

onFail defaults to error, which stops only the commands that need the package manager

```
<version>
```

## `node assert-npm.cjs`

```
Node.js children inherit the npm and npx of Node.js
```

## `vp env current pm`

```
VITE+ - The Unified Toolchain for the Web

Package Manager:
  Declared  vlt
  Source    devEngines.packageManager
  Status    not managed by Vite+
```

## `vp env pin`

```
VITE+ - The Unified Toolchain for the Web

Pinned version: 22.23.4
  Source: <workspace>/package.json (devEngines.runtime)

Pinned package manager: vlt (not managed by Vite+)
  Source: <workspace>/package.json (devEngines.packageManager)
```

## `vp env unpin pm`

```
VITE+ - The Unified Toolchain for the Web

Vite+ does not manage vlt. No changes made.
  Source: package.json (devEngines.packageManager)
```

## `vp install`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: devEngines.packageManager "vlt" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vpt print-file package.json`

```
{"private":true,"devEngines":{"runtime":{"name":"node","version":"<version>"},"packageManager":{"name":"vlt","version":"1.0.0"}}}
```
