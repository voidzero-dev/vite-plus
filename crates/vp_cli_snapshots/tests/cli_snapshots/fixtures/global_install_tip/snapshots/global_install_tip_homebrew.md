# global_install_tip_homebrew

If Homebrew manages `vp`, only `brew upgrade` updates it.

## `node setup-homebrew.mjs`


## `PATH=${workspace}/core/shims${PATH_SEPARATOR}${PATH} npm install -g vite-plus@latest`

Homebrew Core

```
note: To update the global Vite+ CLI, run `brew upgrade vite-plus`.

added 1 package in <duration>
note: 'vpr' is a Vite+ default shim; the npm-installed copy is not linked.
note: 'vpx' is a Vite+ default shim; the npm-installed copy is not linked.
```

## `PATH=${workspace}/tap/shims${PATH_SEPARATOR}${PATH} npm install -g vite-plus@latest`

The official tap

```
note: To update the global Vite+ CLI, run `brew upgrade voidzero-dev/vite-plus/vp`.

changed 1 package in <duration>
note: 'vpr' is a Vite+ default shim; the npm-installed copy is not linked.
note: 'vpx' is a Vite+ default shim; the npm-installed copy is not linked.
```
