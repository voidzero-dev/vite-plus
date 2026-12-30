# command_terminal_title_signals

The previous title comes back when a signal ends the command.

## `cd apps/web && vpt print-titles --signal-after SIGINT Local -- vp dev`

Vite handles Ctrl+C and then sends itself the signal again.

```
save
set "@acme/web - vp dev"
set ""
restore
ended by signal 2
```

## `cd apps/web && vpt print-titles --signal-after SIGTERM 'built in' -- vp build --watch`

```
save
set "@acme/web - vp build"
set ""
restore
ended by signal 15
```

## `cd apps/web && vpt print-titles --signal-after SIGTERM 'Rebuilt in' -- vp pack src/index.js --watch`

```
save
set "@acme/web - vp pack"
set ""
restore
ended by signal 15
```

## `NODE_OPTIONS=--import=./report-signal.mjs vpt print-titles --signal-after SIGINT Local -- vp dev apps/web`

A preload that listens for the signal still runs once.

```
save
set "@acme/web - vp dev"
set ""
restore
ended by signal 2
```

## `vpt print-file signals.log`

```
SIGINT
```
