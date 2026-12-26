# command_dev_preview_global_signal

Global vp dev and vp preview hand their PID to the server, so a signal to that PID stops it and frees the port.

## `node probe-signals.mjs dev preview`

```
vp dev: SIGTERM to the launch PID stopped the server
vp dev: SIGINT to the launch PID stopped the server
vp dev: SIGHUP to the launch PID stopped the server
vp dev: SIGKILL to the launch PID stopped the server
vp preview: SIGTERM to the launch PID stopped the server
vp preview: SIGINT to the launch PID stopped the server
vp preview: SIGHUP to the launch PID stopped the server
vp preview: SIGKILL to the launch PID stopped the server
```
