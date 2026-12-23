# command_logs_omit_args_global

Debug logs from package manager runs, shims, and delegation keep argument values out while commands still receive them.

## `node verify.mjs global`

```
vp pm publish: the command receives the value and the logs omit it.
npm shim: the command receives the value and the logs omit it.
vp lint delegation: the command receives the value and the logs omit it.
```
