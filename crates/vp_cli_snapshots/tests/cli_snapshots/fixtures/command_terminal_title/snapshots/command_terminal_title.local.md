# command_terminal_title

The terminal title shows the package and the command, and the previous title comes back at the end.

## `cd apps/web && vpt print-titles -- vp build`

```
save
set "@acme/web - vp build"
set ""
restore
exit code 0
```

## `vpt print-titles -- vp build apps/web`

The root for Vite selects the package.

```
save
set "@acme/web - vp build"
set ""
restore
exit code 0
```

## `cd apps/web && vpt print-titles --interrupt-after Local -- vp dev`

Vite handles Ctrl+C and then sends itself the signal again.

```
save
set "@acme/web - vp dev"
set ""
restore
ended by signal 2
```

## `vpt print-titles -- vp run build:web`

The command in the task does not change the title.

```
save
set "root - vp run build:web"
set ""
restore
exit code 0
```

## `CI=1 vpt print-titles -- vp build apps/web`

CI has no title to change.

```
exit code 0
```
