# pack_backpressure_failed_build

A failed vp pack writes its whole report before it exits, when a slow reader keeps the stdout pipe full.

## `vpt backpressure-run --digest 4,2 -- vp pack`

**Exit code:** 1

```
--- stdout ---
stdout: 4002 lines
ℹ entry: src/index.js
ℹ Build start
report line 1 of 4000 ........................................
report line 2 of 4000 ........................................
... 3996 lines elided ...
report line 3999 of 4000 ........................................
report line 4000 of 4000 ........................................
--- stderr ---
stderr: 19 lines
error: Build failed with 1 error:

[plugin report-then-fail]
RolldownError: the build fails after the report
... 13 lines elided ...
```
