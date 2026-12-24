# exec_parallel_reports_output_errors

## `sh -c 'ulimit -f 1; vp exec --filter '\''app-*'\'' --parallel -- node -p "'\''x'\''.repeat(4096)" > output.log'`

Output that cannot be written, as on a full disk, fails the run

**Exit code:** 1

```
error: File too large (os error 27)
```
