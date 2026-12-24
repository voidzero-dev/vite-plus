# default_package_cjs_factory

A CommonJS config factory can declare defaultPackage after a spread.
Both directories have an index.html, so building the wrong one would also succeed.

## `vp build`

```
VITE+ - The Unified Toolchain for the Web

note: vp build: using ./web (defaultPackage in vite.config.cjs)
✓ 2 modules transformed.
computing gzip size...
dist/index.html  <size> kB │ gzip: <size> kB

✓ built in <duration>
```

## `vpt grep-file web/dist/index.html <h1>web</h1>`

```
web/dist/index.html: found "<h1>web</h1>"
```

## `vpt stat-file dist/index.html --assert missing`

```
dist/index.html: missing
```
