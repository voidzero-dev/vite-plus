# command_dev_preview_global_terminate

On Windows, the server ends with the launch process of global vp dev, global vp preview, and a tool shim.

## `node probe-signals.mjs dev preview node`

```
vp dev: SIGTERM to the launch PID stopped the server
vp dev: SIGKILL to the launch PID stopped the server
vp preview: SIGTERM to the launch PID stopped the server
vp preview: SIGKILL to the launch PID stopped the server
node serve.mjs: SIGTERM to the launch PID stopped the server
node serve.mjs: SIGKILL to the launch PID stopped the server
```
