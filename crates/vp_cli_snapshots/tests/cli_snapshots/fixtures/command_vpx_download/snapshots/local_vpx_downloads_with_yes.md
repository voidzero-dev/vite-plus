# local_vpx_downloads_with_yes

The project-local vpx never asks. It downloads a package by name only with --yes, so that `npx -y` in a package.json script can become `vpx -y`.

## `vpx vp-test-echo hello`

**Exit code:** 1

```
error: vpx: 'vp-test-echo' is not installed in node_modules
note: Add it to devDependencies, or run `vp dlx vp-test-echo` to download and run it.
```

## `vpx -y -s vp-test-echo hello`

```
hello
```
