# env_pin_package_manager_terminal_decline_keeps_pin

## `vp env pin yarn@4.12.0 --no-install`

declining the overwrite prompt preserves the existing package-manager pin

**→ expect-milestone:** `confirm:env-pin:ready`

```
VITE+ - The Unified Toolchain for the Web

warn: Current environment resolves to pnpm from packageManager, but yarn was requested.
  File: package.json
  Field: packageManager
Package manager already pinned to pnpm@10.18.0
Overwrite with yarn@4.12.0? (Y/n):
```

**← write-line:** `n`

```
VITE+ - The Unified Toolchain for the Web

warn: Current environment resolves to pnpm from packageManager, but yarn was requested.
  File: package.json
  Field: packageManager
Package manager already pinned to pnpm@10.18.0
Overwrite with yarn@4.12.0? (Y/n): n
Cancelled.
```

## `vpt print-file package.json`

```
{
  "name": "command-env-package-manager-mismatch",
  "private": true,
  "packageManager": "pnpm@10.18.0"
}
```

## `vpt write-file package.json '{"devEngines": {"packageManager": {"name": "pnpm", "version": "10.18.0+build.1 || 10.19.0"}}}
'`


## `vp env pin pnpm@10.18.0 --no-install`

a range that starts with the same version also asks

**→ expect-milestone:** `confirm:env-pin:ready`

```
VITE+ - The Unified Toolchain for the Web

  File: package.json
  Field: devEngines.packageManager
Package manager already pinned to pnpm@10.18.0+build.1 || 10.19.0
Overwrite with pnpm@10.18.0? (Y/n):
```

**← write-line:** `n`

```
VITE+ - The Unified Toolchain for the Web

  File: package.json
  Field: devEngines.packageManager
Package manager already pinned to pnpm@10.18.0+build.1 || 10.19.0
Overwrite with pnpm@10.18.0? (Y/n): n
Cancelled.
```

## `vpt print-file package.json`

```
{"devEngines": {"packageManager": {"name": "pnpm", "version": "<version>+build.1 || 10.19.0"}}}
```
