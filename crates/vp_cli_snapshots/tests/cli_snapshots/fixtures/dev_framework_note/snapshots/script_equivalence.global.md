# script_equivalence

A plain vp dev script needs no hint, even with Astro installed.

## `vpt json-edit package.json scripts.dev '  vp dev  '`


## `vp dev`

scripts.dev = "  vp dev  "

**→ expect-milestone:** `dev-server:ready`

```

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt json-edit package.json scripts.dev 'vp dev --host'`


## `vp dev`

scripts.dev = "vp dev --host"

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt json-edit package.json scripts.dev 'vp dev --mode staging'`


## `vp dev`

scripts.dev = "vp dev --mode staging"

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt json-edit package.json scripts.dev 'nuxt dev'`


## `vp dev`

scripts.dev = "nuxt dev"

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt json-edit package.json scripts.dev 'astro dev'`


## `vp dev`

scripts.dev = "astro dev"

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt json-edit package.json scripts.dev 'concurrently "vp dev" "node api.js"'`


## `vp dev`

scripts.dev = "concurrently \"vp dev\" \"node api.js\""

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vpr dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```
