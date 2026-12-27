# global_install_strict_allow_scripts

With `strict-allow-scripts`, npm 12 installs a package without scripts and a package whose scripts are allowed.

## `vp env default npm@12.0.2`


## `vp install -g vp-test-echo`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-echo 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
```

## `vp-test-echo ok`

```
ok
```

## `vp install -g vp-test-postinstall`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 12.0
```
