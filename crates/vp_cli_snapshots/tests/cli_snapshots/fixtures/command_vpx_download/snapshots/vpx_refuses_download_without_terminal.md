# vpx_refuses_download_without_terminal

## `vpx vp-test-echo hello`

Nobody can answer without a terminal

**Exit code:** 1

```
error: vpx: 'vp-test-echo' is not installed
note: Add it to devDependencies, or run `vpx -y vp-test-echo` to download and run it.
```

## `CI=true vpx vp-test-echo hello`

CI can have a terminal, but nobody answers there either

**Exit code:** 1

```
error: vpx: 'vp-test-echo' is not installed
note: Add it to devDependencies, or run `vpx -y vp-test-echo` to download and run it.
```
