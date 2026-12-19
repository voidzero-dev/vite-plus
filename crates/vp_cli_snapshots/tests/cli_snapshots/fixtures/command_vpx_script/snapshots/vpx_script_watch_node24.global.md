# vpx_script_watch_node24

On the in-thread module.registerHooks() path, the hooks report the tsconfig files they read and the globs they expanded too.

## `node verify-watch.mjs tsconfig --watch`

```
vpx --watch restarted after a tsconfig paths edit
```

## `node verify-watch.mjs glob-renamed --watch`

```
vpx --watch restarted once after a file that matches a glob was renamed
```
