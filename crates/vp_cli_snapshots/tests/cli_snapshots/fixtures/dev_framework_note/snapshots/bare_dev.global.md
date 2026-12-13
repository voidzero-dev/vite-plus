# bare_dev

The Astro hint stays visible when Vite starts with its original arguments.

## `vp dev`

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To start Astro, run `vp exec astro dev` in `<workspace>`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To start Astro, run `vp exec astro dev` in `<workspace>`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt grep-file vite-argv.json '["dev"]'`

```
vite-argv.json: found "[\"dev\"]"
```

## `vp dev --host 127.0.0.1`

Explicit Vite options suppress the framework hint.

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

## `VP_RUN=1 vp dev`

A task already chose the built-in server.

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
