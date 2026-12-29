# vpx_asks_before_download

## `vpx vp-test-echo hello`

No

**Exit code:** 1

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

**← write-key:** `enter`

```
✔ `vp-test-echo` is not installed. Download and run it? · No
```

## `vpx -s vp-test-echo hello`

Return alone is a yes

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
❯ Yes
  No
  Always allow downloads
  Never allow downloads
```

**← write-key:** `enter`

```
✔ `vp-test-echo` is not installed. Download and run it? · Yes
hello
```

## `vpx -s vp-test-echo hello`

A yes is for one run, so vpx asks again. Escape is a no

**Exit code:** 1

**→ expect-milestone:** `select:vpx-download:ready`

```
? `vp-test-echo` is not installed. Download and run it? ›
❯ Yes
  No
  Always allow downloads
  Never allow downloads
```

**← write-key:** `escape`

```
```

## `vpt mkdir -p node_modules/vp-test-echo`


## `vpt write-file node_modules/vp-test-echo/package.json '{"name":"vp-test-echo"}'`


## `vpx -s vp-test-echo hello`

The project has this package, but no command of that name. The name is not a mistake, so vpx does not ask

```
hello
```
