# unsupported_package_manager_env

## `vp env current`


## `vp env current pm`

Show the declaration, and say that Vite+ does not manage it

```
VITE+ - The Unified Toolchain for the Web

Package Manager:
  Declared  vlt@1.0.0
  Source    packageManager
  Status    not managed by Vite+
```

## `vp env current pm --json`

The JSON output omits package_manager, because Vite+ selects none

```
{}
```

## `vp env exec node --version`

```
<version>
```

## `vp env install`

Without a scope, install only Node.js

```
VITE+ - The Unified Toolchain for the Web

Installing Node.js <version>...
Installed Node.js <version>
```

## `vp env install pm`

The pm scope asks for the package manager, so it fails

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Install error: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vp env print pm`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Install error: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vp env pin`

Show the declaration of the project

```
VITE+ - The Unified Toolchain for the Web

Pinned version: 22.23.4
  Source: <workspace>/package.json (devEngines.runtime)

Pinned package manager: vlt@1.0.0 (not managed by Vite+)
  Source: <workspace>/package.json (packageManager)
```

## `vp env unpin pm`

Vite+ cannot pin this package manager again, so it keeps the declaration

```
VITE+ - The Unified Toolchain for the Web

Vite+ does not manage vlt@1.0.0. No changes made.
  File: package.json
  Field: packageManager
```

## `vp env unpin pm --target dev-engines`

With the dev-engines target, unpin changes only that field

```
VITE+ - The Unified Toolchain for the Web

No matching package-manager pin found. No changes made.
  File: package.json
  Checked fields: devEngines.packageManager
```

## `vpt print-file package.json`

```
{
  "name": "unsupported-package-manager",
  "private": true,
  "packageManager": "vlt@1.0.0",
  "devEngines": {
    "runtime": {
      "name": "node",
      "version": "<version>"
    }
  }
}
```
