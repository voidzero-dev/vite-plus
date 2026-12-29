# npm_global_uninstall_shared_bin_name_windows

## `npm install -g --ignore-scripts ./pkg-a`

```

added 1 package in <duration>
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `npm install -g --ignore-scripts --force ./pkg-b`

```

added 1 package in <duration>
npm warn using --force Recommended protections disabled.
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `vpt print-file $VP_HOME/bin/npm-global-shared-cli.cmd`

```
@echo off
"<npm-prefix>/npm-global-shared-cli.cmd" %*
exit /b %ERRORLEVEL%
```

## `cmd /d /c npm-global-shared-cli.cmd`

```
shared-cli from pkg-b
```

## `npm uninstall -g --ignore-scripts npm-global-shared-pkg-a`

```

removed 1 package in <duration>
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `vpt print-file $VP_HOME/bin/npm-global-shared-cli.cmd`

```
@echo off
setlocal DisableDelayedExpansion
set "_prog=<npm-prefix>/node.exe"
if not exist "%_prog%" set "_prog=node"
if "%_prog%"=="node" set "PATHEXT=%PATHEXT:;.JS;=;%"
"%_prog%" "<npm-prefix>/node_modules/npm-global-shared-pkg-b/./cli.js" %*
exit /b %ERRORLEVEL%
```

## `vpt grep-file $VP_HOME/bin/npm-global-shared-cli.cmd node.exe`

```
<home>/.vite-plus/bin/npm-global-shared-cli.cmd: found "node.exe"
```

## `cmd /d /c npm-global-shared-cli.cmd`

The repaired command still runs pkg-b with Node.js.

```
shared-cli from pkg-b
```

## `vp env which npm-global-shared-cli`

```
VITE+ - The Unified Toolchain for the Web

<npm-prefix>/node_modules/npm-global-shared-pkg-b/./cli.js
  Package:    npm-global-shared-pkg-b
  Source:     npm
  Node:       <version>
```

## `npm uninstall -g --ignore-scripts npm-global-shared-pkg-b`

```

removed 1 package in <duration>
Removed link 'npm-global-shared-cli' from <home>/.vite-plus/bin/npm-global-shared-cli
```

## `vpt stat-file $VP_HOME/bin/npm-global-shared-cli.cmd --assert missing`

```
<home>/.vite-plus/bin/npm-global-shared-cli.cmd: missing
```
