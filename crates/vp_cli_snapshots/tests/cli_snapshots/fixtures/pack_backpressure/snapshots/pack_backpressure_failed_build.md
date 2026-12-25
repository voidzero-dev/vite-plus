# pack_backpressure_failed_build

A failed vp pack writes its whole report and the error before it exits, when a slow reader keeps the pipe full.

## `vpt backpressure-run --merge-stderr --digest 4,6 -- vp pack`

**Exit code:** 1

```
--- stdout and stderr ---
stdout and stderr: 4007 lines
ℹ entry: src/index.js
ℹ Build start
report line 1 of 4000 ........................................
report line 2 of 4000 ........................................
... 3997 lines elided ...
report line 4000 of 4000 ........................................
error: Build failed with 1 error:

[plugin report-then-fail]
RolldownError: the build fails after the report
```
