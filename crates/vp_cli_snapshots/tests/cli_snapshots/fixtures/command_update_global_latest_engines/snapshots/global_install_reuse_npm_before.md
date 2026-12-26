# global_install_reuse_npm_before

A release date cutoff excludes the installed pin. npm rejects the exact request and selects an older release for the bare name.

## `vp i -g yocto-queue@1.2.2`

```
info: Installing 1 global package with Node.js <version>
 Installed yocto-queue 1.2.2
```

## `npm_config_before=2024-01-01 node install-error.mjs yocto-queue@1.2.2`

**Exit code:** 1

```
ETARGET
```

## `vp list -g yocto-queue`

The failed install keeps 1.2.2 active.

```
Package             Node version   Binaries
---                 ---            ---
yocto-queue@1.2.2   <version>
```

## `npm_config_before=2024-01-01 vp i -g yocto-queue`

```
info: Installing 1 global package with Node.js <version>
 Installed yocto-queue 1.0.0
```
