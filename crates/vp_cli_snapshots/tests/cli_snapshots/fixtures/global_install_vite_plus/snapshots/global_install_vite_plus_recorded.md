# global_install_vite_plus_recorded

Older versions of Vite+ recorded `vite-plus` as a global package. An update of all packages skips it and still updates the others.

## `vpt write-file $VP_HOME/packages/vite-plus.json '{"name":"vite-plus","version":"1.12.0","platform":{"node":"22.18.0"},"bins":[],"manager":"npm","installedAt":"2026-01-01T00:00:00Z"}'`


## `vpt write-file $VP_HOME/packages/vp-test-echo.json '{"name":"vp-test-echo","version":"0.9.0","platform":{"node":"22.18.0"},"bins":[],"manager":"npm","installedAt":"2026-01-01T00:00:00Z"}'`


## `vp update -g`

```
info: Updating 1 global package with Node.js <version>
 Updated vp-test-echo to 1.0.0
  Bins: vp-test-echo, vp-test-echo-alias
warn: Skipped vite-plus, because `vp update -g` cannot update the global CLI. Run `vp remove -g vite-plus` to remove this copy.
```

## `vp remove -g vite-plus`

```
- Uninstalled vite-plus
```

## `vp list -g`

```
Package              Node version   Binaries
---                  ---            ---
vp-test-echo@1.0.0   <version>        vp-test-echo, vp-test-echo-alias
```
