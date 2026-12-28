# unsupported_package_manager_commands

## `vp install`

A command that runs the package manager fails and names the declaration

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vp add example`

**Exit code:** 1

```
error: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vp dlx example`

**Exit code:** 1

```
error: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vpx example`

**Exit code:** 1

**→ expect-milestone:** `text:vpx-download:ready`

```
`example` is not installed. Download it from npm and run it? (yes/No/always/never):
```

**← write-line:** `y`

```
`example` is not installed. Download it from npm and run it? (yes/No/always/never): y
error: vpx: packageManager "vlt@1.0.0" in <workspace>/package.json is not supported (supported: pnpm, yarn, npm, bun). Run that package manager directly.
```

## `vpt list-dir .`

No other package manager wrote a lockfile

```
assert-npm.cjs
package.json
```
