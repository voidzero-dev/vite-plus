# pack_backpressure_failed_vite_build

A failed vp build writes its whole report and the error before it exits, when a slow reader keeps the pipe full.

## `vpt backpressure-run --merge-stderr --digest 4,6 -- vp build`

**Exit code:** 1

```
--- stdout and stderr ---
stdout and stderr: 4015 lines
report line 1 of 4000 ........................................
report line 2 of 4000 ........................................
report line 3 of 4000 ........................................
report line 4 of 4000 ........................................
... 4005 lines elided ...

  [plugin report-then-fail]
  RolldownError: the build fails after the report
  ] {
    errors: [Getter/Setter]
  }
```
