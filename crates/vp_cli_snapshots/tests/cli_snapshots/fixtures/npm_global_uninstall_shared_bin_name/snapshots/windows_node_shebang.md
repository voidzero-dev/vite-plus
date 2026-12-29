# windows_node_shebang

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

## `npm uninstall -g --ignore-scripts npm-global-shared-pkg-a`

```

removed 1 package in <duration>
Linked 'npm-global-shared-cli' to <home>/.vite-plus/bin/npm-global-shared-cli.cmd
```

## `vpt print-file $VP_HOME/bin/npm-global-shared-cli.cmd`

```
@echo off
setlocal DisableDelayedExpansion
set NODE_NO_WARNINGS=1
set CLI_LABEL=a=^"b^" ^& %%NODE_NO_WARNINGS%%!
set "_prog=<npm-prefix>/node.exe"
if not exist "%_prog%" set "_prog=node"
if "%_prog%"=="node" set "PATHEXT=%PATHEXT:;.JS;=;%"
"%_prog%" "--import" "./register hook.mjs" "<npm-prefix>/node_modules/npm-global-shared-pkg-b/./cli.js" %*
exit /b %ERRORLEVEL%
```

## `git -c 'alias.shared='\!'bash npm-global-shared-cli' shared 'two words'`

```
1 a="b" & %NODE_NO_WARNINGS%!
preloaded PATH ["two words"]
```

## `vpt grep-file $VP_HOME/bin/npm-global-shared-cli.cmd node.exe`

```
<home>/.vite-plus/bin/npm-global-shared-cli.cmd: found "node.exe"
```

## `cmd /d /c npm-global-shared-cli.cmd 'two words'`

```
1 a="b" & %NODE_NO_WARNINGS%!
preloaded PATH ["two words"]
```

## `vp env which npm-global-shared-cli`

```
VITE+ - The Unified Toolchain for the Web

<npm-prefix>/node_modules/npm-global-shared-pkg-b/./cli.js
  Package:    npm-global-shared-pkg-b
  Source:     npm
  Node:       <version>
```

## `vpt cp $VP_HOME/js_runtime/node/24.22.1/node.exe $NPM_CONFIG_PREFIX/node.exe`

```
```

## `git -c 'alias.shared='\!'bash npm-global-shared-cli' shared 'two words'`

```
1 a="b" & %NODE_NO_WARNINGS%!
preloaded prefix ["two words"]
```
