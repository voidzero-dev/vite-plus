# command_terminal_title_windows

The previous title of the console comes back after a normal end and after Ctrl+C.

## `vpt console-title -- vp build --logLevel silent apps/web`

```
during: @acme/web - vp build
after: previous title
```

## `vpt console-title -- vp dev --logLevel silent apps/web`

**→ expect-milestone:** `dev-server:ready`

```
```

**← write-key:** `ctrl-c`

```
during: @acme/web - vp dev
after: previous title
```
