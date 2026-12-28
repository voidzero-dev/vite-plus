# vpx_asks_before_download

## `vpx vp-test-echo hello`

no applies to this run only

**Exit code:** 1

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (Yes/no/never):
```

**← write-line:** `no`

```
`vp-test-echo` is not installed. Download it from npm and run it? (Yes/no/never): no
```

## `vpx -s vp-test-echo hello`

Return alone is a yes

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (Yes/no/never):
```

**← write-line:** ``

```
`vp-test-echo` is not installed. Download it from npm and run it? (Yes/no/never):
hello
```

## `vpx -s vp-test-echo hello`

The yes counts for the next runs of this package

```
hello
```

## `vpx vp-test-echo hello`

It does not count without a terminal

**Exit code:** 1

```
error: vpx: 'vp-test-echo' is not installed
note: Add it to devDependencies, or run `vpx -y vp-test-echo` to download and run it.
```

## `vpx vp-test-other hello`

Or for another package

**Exit code:** 1

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-other` is not installed. Download it from npm and run it? (Yes/no/never):
```

**← write-line:** `no`

```
`vp-test-other` is not installed. Download it from npm and run it? (Yes/no/never): no
```

## `cd other-registry && vpx vp-test-echo hello`

Or in a project with another registry

**Exit code:** 1

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (Yes/no/never):
```

**← write-line:** `no`

```
`vp-test-echo` is not installed. Download it from npm and run it? (Yes/no/never): no
```
