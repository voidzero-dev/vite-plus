# vpx_never_allows_downloads

## `vpx vp-test-echo hello`

**Exit code:** 1

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
❯ Yes
  No
  Always allow downloads
  Never allow downloads
```

**← write-key:** `up`

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
  Yes
  No
  Always allow downloads
❯ Never allow downloads
```

**← write-key:** `enter`

```
✔ `vp-test-echo` is not installed. Download and run it? · Never allow downloads
note: Saved "vpxDownload": "deny" in ~/.vite-plus/config.json.
```

## `vpx vp-test-echo hello`

The next run fails without a question

**Exit code:** 1

```
error: vpx: command 'vp-test-echo' is not installed
note: "vpxDownload" is "deny" in ~/.vite-plus/config.json.
note: Add its package to devDependencies, or run `vpx -y vp-test-echo` to download and run it.
```

## `vpx vp-test-echo hello`

Also without a terminal

**Exit code:** 1

```
error: vpx: command 'vp-test-echo' is not installed
note: "vpxDownload" is "deny" in ~/.vite-plus/config.json.
note: Add its package to devDependencies, or run `vpx -y vp-test-echo` to download and run it.
```

## `vpx -s vp-test-echo@1.0.0 hello`

A version asks for a download

```
hello
```

## `vp dlx -s vp-test-echo hello`

So does vp dlx

```
hello
```

## `vpx -y -s vp-test-echo hello`

--yes overrides the saved answer

```
hello
```
