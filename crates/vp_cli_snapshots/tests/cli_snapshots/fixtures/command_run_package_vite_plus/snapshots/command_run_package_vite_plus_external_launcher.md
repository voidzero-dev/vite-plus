# command_run_package_vite_plus_external_launcher

A standalone `vp` outside VP_HOME, as a CI job downloads it, installs a managed copy on
first start and runs that copy on later starts. With the standalone `vp` first on PATH,
a root script `vp -C packages/model build` still runs the global CLI, which selects the
package's Node.js 24 over the root's 22.

## `vpt json-edit package.json devDependencies '{"typescript":"6.0.3"}'`


## `vp install --ignore-scripts`


## `vpt write-file .node-version 22.23.4`


## `vpt write-file packages/model/.node-version 24.22.1`


## `vpt mkdir -p launcher`


## `vpt cp $VP_HOME/current/bin/vp launcher/vp`


## `vpt write-file home/.vp-owned vite-plus-owned-directory`


## `node external-launcher.mjs runtimes`


## `VP_HOME=${workspace}/home VP_SKIP_DEPS_INSTALL=1 VP_VERSION=launcher-test VP_SELF_SETUP_NO_MODIFY_PATH=1 VP_NODE_MANAGER=yes ./launcher/vp --help`

First start installs the managed copy


## `vpt mkdir -p home/launcher-test/node_modules`


## `node external-launcher.mjs vite-plus`


## `vpt stat-file home/launcher-test/bin/.vp-setup-complete --assert file`

```
home/launcher-test/bin/.vp-setup-complete: file
```

## `VP_HOME=${workspace}/home VP_SKIP_DEPS_INSTALL=1 VP_VERSION=launcher-test PATH=${workspace}/launcher${PATH_SEPARATOR}${PATH} ./launcher/vp run build:model`

```
VITE+ - The Unified Toolchain for the Web

$ vp -C packages/model build ⊘ cache disabled
VITE+ - The Unified Toolchain for the Web

Build uses this package's Vite: true
✓ 5 modules transformed.
computing gzip size...
dist/index.html                <size> kB │ gzip: <size> kB
dist/assets/index-<hash>.js  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt print-file packages/model/node-major.txt`

```
node 24
```
