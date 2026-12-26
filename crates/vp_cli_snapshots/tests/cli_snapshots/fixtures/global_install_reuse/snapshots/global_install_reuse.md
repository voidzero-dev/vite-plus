# global_install_reuse

Repeated global installs reuse a working package and record the requested version spec. A forced install, a change to script handling, or a missing binary configuration requires a fresh installation.

## `vp i -g vp-test-echo`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed vp-test-echo 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
```

## `node check-install.mjs initial`


## `vp i -g vp-test-echo`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
Already installed vp-test-echo 1.0.0 (use --force to reinstall)
```

## `node check-install.mjs reused`


## `vp add -g vp-test-echo@1.0.0`

```
info: Installing 1 global package with Node.js <version>
Already installed vp-test-echo 1.0.0 (use --force to reinstall)
```

## `node check-install.mjs reused 1.0.0`


## `vp install -g vp-test-echo@1.0.0`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
Already installed vp-test-echo 1.0.0 (use --force to reinstall)
```

## `node check-install.mjs reused 1.0.0`


## `vp install -g vp-test-echo@^1 vp-test-upper`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 2 global packages with Node.js <version>
Already installed vp-test-echo 1.0.0 (use --force to reinstall)
 Installed vp-test-upper 1.0.0
  Bins: vp-test-upper
```

## `node check-install.mjs reused ^1`


## `vp install -g vp-test-echo`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
Already installed vp-test-echo 1.0.0 (use --force to reinstall)
```

## `node check-install.mjs reused`


## `vp-test-echo still callable`

```
still callable
```

## `vp add -g --force vp-test-echo`

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-echo 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
```

## `node check-install.mjs replaced`


## `vp install -g --ignore-scripts vp-test-echo`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed vp-test-echo 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
```

## `node check-install.mjs replaced`


## `vp install -g vp-test-echo`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed vp-test-echo 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
```

## `node check-install.mjs replaced`


## `vpt rm $VP_HOME/bins/vp-test-echo-alias.json`


## `vp install -g vp-test-echo`

```
VITE+ - The Unified Toolchain for the Web

info: Installing 1 global package with Node.js <version>
 Installed vp-test-echo 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
```

## `node check-install.mjs replaced`


## `vp-test-echo-alias repaired`

```
repaired
```
