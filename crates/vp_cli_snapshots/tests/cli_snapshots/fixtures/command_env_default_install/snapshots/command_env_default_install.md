# command_env_default_install

A default is installed before it is saved, so the list shows it right away. --no-install saves it and leaves the download for first use.

## `vp env default pnpm@10.18.0`

install pnpm, then save it as the default

```
VITE+ - The Unified Toolchain for the Web

Installing pnpm <version>...
✓ Default pnpm version set to 10.18.0
```

## `vp env list pnpm`

the new default is listed as installed

```
VITE+ - The Unified Toolchain for the Web

pnpm
  * 10.18.0 current default

note: Run `vp env clean` to free disk space from unused managed runtimes and package manager caches.
```

## `vp env default pnpm@10.18.0+sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfb`

a hash that the pnpm tarball does not match fails the install and leaves the previous default

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

Installing pnpm <version>...
error: Failed to install pnpm <version>: Hash mismatch for pnpm@10.18.0: expected sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfb, got sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa
The `packageManager` hash covers the npm package tarball. Corepack hashes the same artifact. The default was not changed. Use --no-install to set it without downloading.
```

## `vp env default pnpm`

the default is still pnpm 10.18.0 without a hash

```
VITE+ - The Unified Toolchain for the Web

Default pnpm version: 10.18.0
  Set via: <home>/.vite-plus/config.json
```

## `vp env default yarn@4.12.0 --no-install`

save the default without downloading it

```
VITE+ - The Unified Toolchain for the Web

✓ Default yarn version set to 4.12.0
note: Defaults will be downloaded on first use.
```

## `vp env list yarn`

yarn is not installed yet

```
VITE+ - The Unified Toolchain for the Web

Yarn
  No versions installed.

note: Run `vp env clean` to free disk space from unused managed runtimes and package manager caches.
```
