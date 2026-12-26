# vpx_script_watch_broken_import

vpx --watch reruns the script when an imported file that stopped it with an error is corrected: a file the load hook cannot transform, and one that Node.js cannot parse after the hook. It does so too for a file that only a worker thread or a required ES module imports. Node.js 22.23.4 runs the ESM hooks in-thread, and 22.18.0 runs them off-thread.

## `node verify-watch.mjs broken-ts --watch`

```
vpx --watch restarted after an imported .ts file that did not compile was corrected
```

## `node verify-watch.mjs broken-json --watch`

```
vpx --watch restarted after an imported JSON file with a syntax error was corrected
```

## `node verify-watch.mjs broken-required --watch`

```
vpx --watch restarted after a file that a required ES module imports and that did not compile was corrected
```

## `node verify-watch.mjs broken-worker --watch`

```
vpx --watch restarted after a file that a worker imports and that did not compile was corrected
```

## `node verify-watch.mjs worker --watch`

```
vpx --watch restarted after a file that a worker imports changed
```

## `VP_NODE_VERSION=22.18.0 node verify-watch.mjs broken-required --watch`

```
vpx --watch restarted after a file that a required ES module imports and that did not compile was corrected
```

## `VP_NODE_VERSION=22.18.0 node verify-watch.mjs broken-worker --watch`

```
vpx --watch restarted after a file that a worker imports and that did not compile was corrected
```

## `VP_NODE_VERSION=22.18.0 node verify-watch.mjs worker --watch`

```
vpx --watch restarted after a file that a worker imports changed
```
