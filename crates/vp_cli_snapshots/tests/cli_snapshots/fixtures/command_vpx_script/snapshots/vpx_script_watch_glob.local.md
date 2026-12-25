# vpx_script_watch_glob

With oxc-node's OXC_IMPORT_GLOB, vpx --watch reruns the script when a file that matches an import.meta.glob call is added, removed, or renamed. Node.js 22.18.0 runs the ESM hooks off-thread, and 24.22.1 runs them in-thread.

## `node verify-watch.mjs glob-added --watch`

```
vpx --watch restarted after a file that matches a glob was added
```

## `node verify-watch.mjs glob-removed --watch`

```
vpx --watch restarted after a file that matches a glob was removed
```

## `node verify-watch.mjs glob-renamed --watch`

```
vpx --watch restarted once after a file that matches a glob was renamed
```

## `node verify-watch.mjs glob-unrelated --watch`

A new file that does not match and an edit of a matched file that the script did not load

```
vpx --watch restarted only for the file that matches the glob
```

## `node verify-watch.mjs glob-required --watch`

```
vpx --watch restarted for a glob in a file that a worker requires
```

## `VP_NODE_VERSION=24.22.1 node verify-watch.mjs glob-added --watch`

```
vpx --watch restarted after a file that matches a glob was added
```

## `VP_NODE_VERSION=24.22.1 node verify-watch.mjs glob-removed --watch`

```
vpx --watch restarted after a file that matches a glob was removed
```

## `VP_NODE_VERSION=24.22.1 node verify-watch.mjs glob-required --watch`

```
vpx --watch restarted for a glob in a file that a worker requires
```
