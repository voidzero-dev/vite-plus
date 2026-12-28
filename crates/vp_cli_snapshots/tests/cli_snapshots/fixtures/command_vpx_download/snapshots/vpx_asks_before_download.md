# vpx_asks_before_download

## `vpx vp-test-echo hello`

Return alone declines

**Exit code:** 1

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** ``

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

## `vpx -s vp-test-echo hello`

yes covers this run only

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `yes`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never): yes
hello
```

## `vpx -s vp-test-echo hello`

always runs the package and saves the answer

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `always`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never): always
note: Saved "vpxDownload": "allow" in ~/.vite-plus/config.json.
hello
```

## `vpx -s vp-test-echo hello`

No question after always

```
hello
```
