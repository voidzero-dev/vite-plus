# exec_parallel_reports_output_errors

## `node --version`

Prepare Node.js before the file size limit applies


## `sh -c 'ulimit -f 1; vp exec --filter '\''app-*'\'' --parallel --report-summary -- node -p "'\''x'\''.repeat(4096)" > output.log'`

Output that cannot be written, as on a full disk, fails the run

**Exit code:** 1

```
error: File too large (os error 27)
```

## `node -p 'const s = require('\''./vp-exec-summary.json'\'').executionStatus; Object.keys(s).map((name) => `${name}: ${s[name].status}`).join('\''\n'\'')'`

The summary is still written

```
app-a: passed
app-b: passed
```
