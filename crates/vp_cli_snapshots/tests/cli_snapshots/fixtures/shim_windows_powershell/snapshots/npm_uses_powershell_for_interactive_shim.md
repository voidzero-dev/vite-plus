# npm_uses_powershell_for_interactive_shim

## `node prepare.cjs npm`


## `npm --flag 'value with spaces' path\file`

The npm.exe proxy shares the same managed launcher policy.

```
launcher=ps1
arguments, environment, cwd, and Node selection preserved
```

## `npm --flag 'value with spaces' path\file`

Non-interactive npm calls retain the batch launcher.

```
launcher=cmd
arguments, environment, cwd, and Node selection preserved
```

## `vp env exec --npm 10.8.2 npm --flag 'value with spaces' path\file`

Explicit npm selection uses the same interactive PowerShell launcher.

```
launcher=ps1
arguments, environment, cwd, and Node selection preserved
```

## `vp env exec --npm 10.8.2 npm.cmd --flag 'value with spaces' path\file`

Naming npm.cmd explicitly keeps the batch launcher even with interactive stdin.

```
launcher=cmd
arguments, environment, cwd, and Node selection preserved
```

## `vp env exec --npm 10.8.2 npm --flag 'value with spaces' path\file`

With piped stdin, env exec keeps the batch launcher.

```
launcher=cmd
arguments, environment, cwd, and Node selection preserved
```
