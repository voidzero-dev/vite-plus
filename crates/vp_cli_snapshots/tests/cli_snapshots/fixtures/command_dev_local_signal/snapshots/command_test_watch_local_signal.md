# command_test_watch_local_signal

SIGTERM or SIGINT to the PID of project-local vp test watch leaves no process, not even Vitest's watchdog.

## `node probe-watch.mjs test`

```
SIGTERM to the launch PID left no process
SIGINT to the launch PID left no process
```
