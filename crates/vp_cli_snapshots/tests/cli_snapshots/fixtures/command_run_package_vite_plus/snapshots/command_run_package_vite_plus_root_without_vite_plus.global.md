# command_run_package_vite_plus_root_without_vite_plus

The root declares no vite-plus, so its tasks find no `node_modules/.bin/vp`, and the `vp`
on PATH is the CLI that runs the case. A root script `vp -C packages/model build` still
builds with the package's instance: the global CLI resolves that instance itself, and the
local CLI's package bin belongs to another installation, so the package's CLI runs instead.

## `vpt json-edit package.json devDependencies '{"typescript":"6.0.3"}'`


## `vp install --ignore-scripts`


## `vp run build:model`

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
