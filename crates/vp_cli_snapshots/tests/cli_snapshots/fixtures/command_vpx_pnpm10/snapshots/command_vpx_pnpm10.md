# command_vpx_pnpm10

## `vpx -s vp-test-echo hello`

should run vp-test-echo via dlx fallback

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `y`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never): y
hello
```
