# vpx_downloads_in_background_job

A background job must not read from the terminal, or SIGTTIN stops it. Interactive Bash enables job control, and `wait` returns 149 if the job stops. The shell's stderr is discarded because Bash versions differ in when they report job status.

## `bash --noprofile --norc -ic 'exec 2>/dev/null; vpx -s vp-test-echo hello 2>/dev/tty & wait %1; echo "exit status: $?"'`

```
hello
exit status: 0
```
