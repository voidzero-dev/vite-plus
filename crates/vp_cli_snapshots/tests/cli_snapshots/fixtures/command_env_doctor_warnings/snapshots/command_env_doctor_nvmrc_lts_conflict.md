# command_env_doctor_nvmrc_lts_conflict

Doctor warns when `engines.node` selects Node.js 24 but `.nvmrc` requests Node.js 22 through `lts/jod`.

## `vpt write-file $HOME/.profile '. "$HOME/.vite-plus/env"'`


## `vpt write-file $VP_HOME/js_runtime/node/index_cache.json '{"expires_at":4102444800,"source_fingerprint":"sha256.59b7003c27a8fce5a678e30ddd9e9326b7dcf2cbeb484ef0ed75dc0ee2d20dd3","versions":[{"version":"v24.22.1","lts":"Krypton"},{"version":"v22.23.4","lts":"Jod"}]}'`


## `vpt write-file package.json '{"engines":{"node":">=22"}}'`


## `vpt write-file .nvmrc lts/jod`


## `vp env doctor node`

```
VITE+ - The Unified Toolchain for the Web

Installation
  ✓ Bin dir           ~/.vite-plus/bin
  ✓ Data dir          ~/.vite-plus
  ✓ Cache dir         ~/.vite-plus/cache
  ✓ Config dir        ~/.vite-plus
  ✓ State dir         ~/.vite-plus
  ✓ Shims             node

Configuration
  ✓ Node.js           managed mode
  ✓ IDE integration   env sourced in ~/.profile

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ node              ~/.vite-plus/bin/node (vp shim)

Node.js Resolution
    Directory         <workspace>
    Source            <workspace>/package.json (engines.node)
    Version           24.22.1
  ⚠ Node binary       not installed
  note: Version will be downloaded on first use.

devEngines
  ⚠ Runtime           .nvmrc "lts/jod" does not include resolved Node.js <version> from engines.node

⚠ Some warnings found.
```
