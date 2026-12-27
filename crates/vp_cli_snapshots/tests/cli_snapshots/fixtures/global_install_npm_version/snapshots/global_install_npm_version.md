# global_install_npm_version

Global packages use the npm of `vp env use`, then the one of `vp env default`, then the one bundled with Node.js. The npm that the project declares has no effect.

## `vp install -g vp-test-postinstall`

should use the npm bundled with Node.js

```
info: Installing 1 global package with Node.js <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 10.9
```

## `vp env default npm@11.11.0`


## `vpt write-file package.json '{ "packageManager": "npm@11.13.0" }'`


## `vp install -g --force vp-test-postinstall`

should use the default npm, not the one of the project

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 11.11
```

## `VP_NPM_VERSION=10.5.0 vp outdated -g`

should look up versions with the npm of the shell session

```
info: All global packages are up to date.
```

## `vpt stat-file $VP_HOME/package_manager/npm/.cache-v1/10.5.0 --assert dir`

```
<home>/.vite-plus/package_manager/npm/.cache-v1/<version>: dir
```

## `VP_NPM_VERSION=10.5.0 vp install -g --force vp-test-postinstall`

should use the npm of the shell session

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 10.5
```

## `vp env off npm`


## `vp install -g --force vp-test-postinstall`

should still use the default npm, as with Node.js after `vp env off node`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 11.11
```
