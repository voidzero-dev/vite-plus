# command_vpx_no_package_json

## `vpx -s vp-test-echo hello`

should work without package.json

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `y`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never): y
hello
```
