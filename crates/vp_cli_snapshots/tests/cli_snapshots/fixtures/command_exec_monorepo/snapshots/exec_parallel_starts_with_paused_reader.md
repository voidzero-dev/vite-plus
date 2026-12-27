# exec_parallel_starts_with_paused_reader

## `node paused-reader.cjs`

Every package starts even when nobody reads the output yet

```
all packages started before the first read: true
app-a command line comes before its output: true
app-b command line comes before its output: true
exit code 0
```
