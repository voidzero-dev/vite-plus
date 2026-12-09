# command_self_setup_external_homebrew

## `vpt mkdir -p brew-prefix/bin user`


## `vpt cp $VP_HOME/bin/vp brew-prefix/bin/vp`


## `vpt write-file brew-prefix/INSTALL_RECEIPT.json '{"homebrew_version":"7.0.2","source":{"tap":"fengmk2/core"}}'`


## `vpt write-file brew-prefix/node_modules/vite-plus/package.json '{"name":"vite-plus"}'`


## `vpt write-file brew-prefix/node_modules/vite-plus/dist/bin.js 'console.log('\''bundled CLI'\'');'`


## `HOME=${workspace}/user VP_NODE_MANAGER=no VP_PM_MANAGER=no ./brew-prefix/bin/vp --help`


## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade`

**Exit code:** 1

```
error: Upgrade error: Homebrew manages this installation. Run `brew upgrade fengmk2/core/vite-plus` to update it.
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade --force`

**Exit code:** 1

```
error: Upgrade error: Homebrew manages this installation. Run `brew upgrade fengmk2/core/vite-plus` to update it.
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade 0.0.1 --registry http://127.0.0.1:9`

**Exit code:** 1

```
error: Upgrade error: Homebrew manages this installation. Run `brew upgrade fengmk2/core/vite-plus` to update it.
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade --rollback`

**Exit code:** 1

```
error: Upgrade error: Homebrew manages this installation. Run `brew upgrade fengmk2/core/vite-plus` to update it.
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade --silent`

**Exit code:** 1

```
error: Upgrade error: Homebrew manages this installation. Run `brew upgrade fengmk2/core/vite-plus` to update it.
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade --check`

```
info: Homebrew manages this installation. Run `brew outdated fengmk2/core/vite-plus` to check for updates.
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade --check --silent`

```
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp upgrade --background-check`

```
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp env off`

```
VITE+ - The Unified Toolchain for the Web

✓ Node.js and package-manager management set to system-first.

Selected commands and shims will now prefer system tools, falling back to managed tools.

Run `vp env on` to always use Vite+ managed tools.
```

## `vpt stat-file user/.local/share/vite-plus/current --assert missing`

```
user/.local/share/vite-plus/current: missing
```

## `vpt stat-file user/.cache/vite-plus/upgrade-check.json --assert missing`

```
user/.cache/vite-plus/upgrade-check.json: missing
```

## `vpt stat-file brew-prefix/bin/.vp-setup-complete --assert missing`

```
brew-prefix/bin/.vp-setup-complete: missing
```

## `HOME=${workspace}/user ./user/.local/share/vite-plus/bin/vp implode --yes`

Cleanup removes user data and leaves the Homebrew package installed

```
✓ Vite+ removed 14 shims.
✓ Removed <workspace>/user/.cache/vite-plus
✓ Removed <workspace>/user/.config/vite-plus
✓ Removed <workspace>/user/.local/share/vite-plus
✓ Removed <workspace>/user/.local/state/vite-plus

✓ Vite+ removed its verified files and shell entries from your system.
note: The Homebrew package remains installed. Run `brew uninstall fengmk2/core/vite-plus` to remove it.
note: To run `vp` again, restart your terminal or run `hash -r` in Bash. The remaining Homebrew package will start setup again.
note: Restart your terminal to apply shell changes.
```

## `vpt stat-file user/.local/share/vite-plus --assert missing`

```
user/.local/share/vite-plus: missing
```

## `vpt stat-file user/.config/vite-plus --assert missing`

```
user/.config/vite-plus: missing
```

## `vpt stat-file brew-prefix/bin/vp --assert file`

```
brew-prefix/bin/vp: file
```

## `vpt stat-file brew-prefix/INSTALL_RECEIPT.json --assert file`

```
brew-prefix/INSTALL_RECEIPT.json: file
```

## `vpt stat-file brew-prefix/node_modules/vite-plus/dist/bin.js --assert file`

```
brew-prefix/node_modules/vite-plus/dist/bin.js: file
```
