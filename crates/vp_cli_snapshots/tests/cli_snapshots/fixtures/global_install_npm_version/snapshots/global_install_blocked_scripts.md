# global_install_blocked_scripts

npm 12 exits successfully after it blocks install scripts, so a global install shows a warning.

## `vp env default npm@12.0.2`


## `vp install -g vp-test-postinstall`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
warn: npm blocked these install scripts:
  vp-test-postinstall@1.0.0 (postinstall: node postinstall.cjs)
To allow them, add `vp-test-postinstall` to the comma-separated `allow-scripts` list in your user .npmrc file and run `vp install -g vp-test-postinstall` again.
```

## `vp-test-postinstall`

```
postinstall did not run
```

## `npm_config_loglevel=silent npm_config_json=true vp install -g vp-test-postinstall`

should show the warning when npm settings hide it

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
warn: npm blocked these install scripts:
  vp-test-postinstall@1.0.0 (postinstall: node postinstall.cjs)
To allow them, add `vp-test-postinstall` to the comma-separated `allow-scripts` list in your user .npmrc file and run `vp install -g vp-test-postinstall` again.
```

## `npm_config_allow_scripts=vp-test-echo vp install -g vp-test-postinstall`

should name the environment variable, because npm then ignores `allow-scripts` in `.npmrc`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
warn: npm blocked these install scripts:
  vp-test-postinstall@1.0.0 (postinstall: node postinstall.cjs)
To allow them, add `vp-test-postinstall` to the comma-separated list in the `npm_config_allow_scripts` environment variable, which overrides .npmrc files, and run `vp install -g vp-test-postinstall` again.
```

## `VP_NPM_VERSION=11.11.0 vp install -g vp-test-postinstall`

should reinstall because npm 11 runs the scripts

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 11.11
```

## `npm_config_allow_scripts=vp-test-postinstall vp install -g vp-test-postinstall`

should reinstall because `allow-scripts` changed

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed vp-test-postinstall 1.0.0
  Bins: vp-test-postinstall
```

## `vp-test-postinstall`

```
postinstall ran with npm 12.0
```
