# command_self_setup_homebrew_scoped_mode

Scoped Homebrew commands run without prompting. They detect other tools once and preserve saved modes.

## `node scoped-mode.mjs prepare`


## `HOME=${workspace}/node VP_HOME=${workspace}/node/vp PATH=${workspace}/system-bin ./brew/bin/vp env off node`

```
VITE+ - The Unified Toolchain for the Web

note: Skipped shell profile changes because VP_HOME or VP_*_DIR is set. Run `vp env doctor` with the same variables to see how to load this installation.
✓ Node.js management set to system-first.

Selected commands and shims will now prefer system tools, falling back to managed tools.

Run `vp env on` to always use Vite+ managed tools.
```

## `HOME=${workspace}/pnpm VP_HOME=${workspace}/pnpm/vp PATH=${workspace}/system-bin ./brew/bin/vp env on pnpm`

```
VITE+ - The Unified Toolchain for the Web

note: Skipped shell profile changes because VP_HOME or VP_*_DIR is set. Run `vp env doctor` with the same variables to see how to load this installation.
✓ pnpm management set to managed.

Selected commands and shims will now use Vite+ managed tools.

Run `vp env off` to prefer system tools instead.
```

## `HOME=${workspace}/pm VP_HOME=${workspace}/pm/vp PATH=${workspace}/brew/bin ./brew/bin/vp env off pm`

Without system Node.js, leave Node.js in managed mode.

```
VITE+ - The Unified Toolchain for the Web

note: Skipped shell profile changes because VP_HOME or VP_*_DIR is set. Run `vp env doctor` with the same variables to see how to load this installation.
✓ Package-manager management set to system-first.

Selected commands and shims will now prefer system tools, falling back to managed tools.

Run `vp env on` to always use Vite+ managed tools.
```

## `node scoped-mode.mjs verify`

```
```

## `HOME=${workspace}/pnpm VP_HOME=${workspace}/pnpm/vp PATH=${workspace}/brew/bin ./brew/bin/vp env off yarn`

Removing system tools from PATH must not change the saved Node.js and npm modes.

```
VITE+ - The Unified Toolchain for the Web

✓ yarn management set to system-first.

Selected commands and shims will now prefer system tools, falling back to managed tools.

Run `vp env on` to always use Vite+ managed tools.
```

## `HOME=${workspace}/pm VP_HOME=${workspace}/pm/vp PATH=${workspace}/system-bin ./brew/bin/vp env on pnpm`

Adding system Node.js to PATH must not override managed mode.

```
VITE+ - The Unified Toolchain for the Web

✓ pnpm management set to managed.

Selected commands and shims will now use Vite+ managed tools.

Run `vp env off` to prefer system tools instead.
```

## `node scoped-mode.mjs verify-saved`

```
```
