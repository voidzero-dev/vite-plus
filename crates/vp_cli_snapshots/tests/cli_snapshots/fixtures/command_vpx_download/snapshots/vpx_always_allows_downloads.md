# vpx_always_allows_downloads

## `vpx -s vp-test-echo hello`

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
❯ Yes
  No
  Always allow downloads
  Never allow downloads
```

**← write-key:** `down`

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
  Yes
❯ No
  Always allow downloads
  Never allow downloads
```

**← write-key:** `down`

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
  Yes
  No
❯ Always allow downloads
  Never allow downloads
```

**← write-key:** `enter`

```
✔ `vp-test-echo` is not installed. Download and run it? · Always allow downloads
note: Saved "vpxDownload": "allow" in ~/.vite-plus/config.json.
hello
```

## `vpx -s vp-test-echo hello`

The next run does not ask

```
hello
```
