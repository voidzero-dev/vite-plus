# command_self_setup_homebrew_ignores_vp_home

## `vpt mkdir -p brew-prefix/bin user`


## `vpt cp $VP_HOME/bin/vp brew-prefix/bin/vp`


## `vpt write-file brew-prefix/INSTALL_RECEIPT.json '{"homebrew_version":"7.0.2","source":{"tap":"fengmk2/core"}}'`


## `vpt write-file brew-prefix/node_modules/vite-plus/package.json '{"name":"vite-plus"}'`


## `vpt write-file brew-prefix/node_modules/vite-plus/dist/bin.js 'console.log('\''bundled CLI'\'');'`


## `vpt write-file user/.bashrc '# Existing shell configuration
'`


## `HOME=${workspace}/user VP_HOME=${workspace}/first bash -c './brew-prefix/bin/vp --help > first.log 2>&1'`

Homebrew vp ignores VP_HOME, which selects the single-root layout of the script installer


## `vpt stat-file first --assert missing`

```
first: missing
```

## `vpt stat-file user/.config/vite-plus/config.json --assert file`

```
user/.config/vite-plus/config.json: file
```

## `HOME=${workspace}/user VP_HOME=${workspace}/second bash -c './brew-prefix/bin/vp --help > second.log 2>&1'`

Another VP_HOME, such as a test root, reuses the completed setup


## `vpt stat-file second --assert missing`

```
second: missing
```

## `vpt print-file user/.bashrc`

The shell profile loads only the default installation

```
# Existing shell configuration

# Vite+ bin (https://viteplus.dev)
. "<workspace>/user/.config/vite-plus/env"
```

## `HOME=${workspace}/user VP_HOME=${workspace}/second bash -c './brew-prefix/bin/vp env doctor > doctor.log 2>&1 || true'`


## `vpt grep-file doctor.log 'Unset VP_HOME.'`

env doctor reports the ignored variable

```
doctor.log: found "Unset VP_HOME."
```
