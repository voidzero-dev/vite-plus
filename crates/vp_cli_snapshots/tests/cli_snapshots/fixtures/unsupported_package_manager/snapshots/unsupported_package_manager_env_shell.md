# unsupported_package_manager_env_shell

## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`

source the env file so the output has no platform-specific IDE guidance


## `vp env doctor pm`

Warn about the declaration, because vp install cannot use it

```
VITE+ - The Unified Toolchain for the Web

Installation
  ✓ Bin dir           ~/.vite-plus/bin
  ✓ Data dir          ~/.vite-plus
  ✓ Cache dir         ~/.vite-plus/cache
  ✓ Config dir        ~/.vite-plus
  ✓ State dir         ~/.vite-plus
  ✓ Shims             npm, npx, pnpm, pnpx, pn, pnx, yarn, yarnpkg, bun, bunx

Configuration
  ✓ Package manager   managed mode
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ npm               ~/.vite-plus/bin/npm (vp shim)
  ✓ npx               ~/.vite-plus/bin/npx (vp shim)
  ✓ pnpm              ~/.vite-plus/bin/pnpm (vp shim)
  ✓ pnpx              ~/.vite-plus/bin/pnpx (vp shim)
  ✓ pn                ~/.vite-plus/bin/pn (vp shim)
  ✓ pnx               ~/.vite-plus/bin/pnx (vp shim)
  ✓ yarn              ~/.vite-plus/bin/yarn (vp shim)
  ✓ yarnpkg           ~/.vite-plus/bin/yarnpkg (vp shim)
  ✓ bun               ~/.vite-plus/bin/bun (vp shim)
  ✓ bunx              ~/.vite-plus/bin/bunx (vp shim)

Package Manager Resolution
    Source            packageManager
  ⚠ Declared          vlt@1.0.0 (not managed by Vite+)

⚠ Some warnings found.
```

## `vp env print`


## `vp env use --no-install`

Without a scope, select only Node.js

```
Using Node.js <version> (resolved from devEngines.runtime)
```

## `vp env use pm --no-install`

**Exit code:** 1

```
error: Install error: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```
