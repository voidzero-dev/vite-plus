# global_install_new_version

Resolve the requested range even when it includes the installed version. An explicit tag can select a different release.

## `vp install -g yocto-queue@1.0.0`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed yocto-queue 1.0.0
```

## `vp install -g yocto-queue@^1.0.0`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed yocto-queue 1.2.2
```

## `vp install -g yocto-queue@latest`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
Already installed yocto-queue 1.2.2 (use --force to reinstall)
```

## `vp install -g yocto-queue@0.1.0`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed yocto-queue 0.1.0
```

## `vp install -g yocto-queue`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed yocto-queue 1.2.2
```
