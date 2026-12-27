# pack_backpressure_failed_test_startup

A vp test run that cannot start writes its whole report and the error before it exits, when a slow reader keeps the pipe full.

## `vpt backpressure-run --merge-stderr --digest 4,6 -- vp test run`

**Exit code:** 1

```
--- stdout and stderr ---
stdout and stderr: 4006 lines
report line 1 of 4000 ........................................
report line 2 of 4000 ........................................
report line 3 of 4000 ........................................
report line 4 of 4000 ........................................
... 3996 lines elided ...

[31m⎯⎯⎯⎯⎯⎯⎯[39m[1m[41m Startup Error [49m[22m[31m⎯⎯⎯⎯⎯⎯⎯⎯[39m
[Error: the build fails after the report] { plugin: 'report-then-fail' }
```
