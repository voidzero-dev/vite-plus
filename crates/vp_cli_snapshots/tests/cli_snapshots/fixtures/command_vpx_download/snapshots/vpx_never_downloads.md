# vpx_never_downloads

## `vpx vp-test-echo hello`

never saves the answer

**Exit code:** 1

**→ expect-milestone:** `text:vpx-download:ready`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `never`

```
`vp-test-echo` is not installed. Download it from npm and run it? (yes/No/always/never): never
note: Saved "vpxDownload": "deny" in ~/.vite-plus/config.json.
```

## `vpx vp-test-echo hello`

The next run fails without a question

**Exit code:** 1

```
error: vpx: 'vp-test-echo' is not installed
note: "vpxDownload" is "deny" in ~/.vite-plus/config.json.
note: Add it to devDependencies, or run `vp dlx vp-test-echo` to download and run it.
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

--yes needs no terminal and overrides the saved answer

```
hello
```
