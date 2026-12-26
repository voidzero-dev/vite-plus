# global_install_reuse_optional_binding

An offline install succeeds without the native package. Retry after caching it, then reuse the repaired installation.

## `npm cache add vp-test-native@1.0.0`


## `npm_config_offline=true vp i -g --ignore-scripts vp-test-native@1.0.0`

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-native 1.0.0
  Bins: vp-test-native
```

## `vp-test-native`

**Exit code:** 1

```
Binding missing
```

## `npm cache add vp-test-upper@1.0.0`


## `npm_config_offline=true vp i -g --ignore-scripts vp-test-native@1.0.0`

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-native 1.0.0
  Bins: vp-test-native
```

## `vp-test-native`

```
Binding loaded
```

## `npm_config_offline=true vp i -g --ignore-scripts vp-test-native@1.0.0`

```
info: Installing 1 global package with Node.js <version>
Already installed vp-test-native 1.0.0 (use --force to reinstall)
```
