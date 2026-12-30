# command_terminal_title_windows

The previous title of the console comes back after a normal end and after Ctrl+C.

## `vpt console-title -- vp build --logLevel silent apps/web`

```
VITE+ - The Unified Toolchain for the Web

during: @acme/web - vp build
after: previous title
```

## `vpt console-title -- vp dev --logLevel silent apps/web`

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web
```

**← write-key:** `ctrl-c`

```
VITE+ - The Unified Toolchain for the Web

during: @acme/web - vp dev
after: previous title
```
