# vpx_script_watch_broken_import

vpx --watch reruns the script when an imported file that stopped it with an error is corrected: a file the load hook cannot transform, and one that Node.js cannot parse after the hook.

## `node verify-watch.mjs broken-ts --watch`

```
vpx --watch restarted after an imported .ts file that did not compile was corrected
```

## `node verify-watch.mjs broken-json --watch`

```
vpx --watch restarted after an imported JSON file with a syntax error was corrected
```
