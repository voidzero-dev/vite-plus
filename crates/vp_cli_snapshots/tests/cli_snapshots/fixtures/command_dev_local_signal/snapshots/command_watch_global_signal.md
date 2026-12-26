# command_watch_global_signal

Global vp build, vp test, and vp pack in watch mode hand their PID to the tool, so a signal to that PID leaves no process.

## `node probe-watch.mjs build`

```
SIGTERM to the launch PID left no process
SIGINT to the launch PID left no process
```

## `node probe-watch.mjs test`

```
SIGTERM to the launch PID left no process
SIGINT to the launch PID left no process
```

## `node probe-watch.mjs test-options-first`

```
SIGTERM to the launch PID left no process
SIGINT to the launch PID left no process
```

## `node probe-watch.mjs pack`

```
SIGTERM to the launch PID left no process
SIGINT to the launch PID left no process
```

## `node probe-watch.mjs pack-false-path`

```
SIGTERM to the launch PID left no process
SIGINT to the launch PID left no process
```
