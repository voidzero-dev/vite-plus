# command_self_setup_homebrew_temporary_home

## `vpt mkdir -p brew-prefix/bin user`


## `vpt cp $VP_HOME/bin/vp brew-prefix/bin/vp`


## `vpt write-file brew-prefix/INSTALL_RECEIPT.json '{"homebrew_version":"7.0.2","source":{"tap":"fengmk2/core"}}'`


## `vpt write-file brew-prefix/node_modules/vite-plus/package.json '{"name":"vite-plus"}'`


## `vpt write-file brew-prefix/node_modules/vite-plus/dist/bin.js 'console.log('\''bundled CLI'\'');'`


## `vpt write-file user/.bashrc '# Existing shell configuration
'`


## `HOME=${workspace}/user VP_HOME=${workspace}/temporary bash -c './brew-prefix/bin/vp --help > temporary.log 2>&1'`

A one-off VP_HOME, such as a test root, starts first-launch setup for that root


## `vpt stat-file temporary/config.json --assert file`

```
temporary/config.json: file
```

## `vpt print-file user/.bashrc`

Setup keeps the override out of the user's shell profiles

```
# Existing shell configuration
```

## `vpt stat-file user/.zshenv --assert missing`

```
user/.zshenv: missing
```

## `vpt grep-file temporary.log 'Skipped shell profile changes'`

```
temporary.log: found "Skipped shell profile changes"
```

## `HOME=${workspace}/user bash -c 'env -u VP_HOME ./brew-prefix/bin/vp --help > default.log 2>&1'`

Without a directory override, first-launch setup still configures the shell


## `vpt print-file user/.bashrc`

```
# Existing shell configuration

# Vite+ bin (https://viteplus.dev)
. "<workspace>/user/.config/vite-plus/env"
```
