# vpx_script_watch_commonjs

In a CommonJS package, vpx --watch gets the report of each file that the script imports as ./file.js, where file.ts exists, even if it reads none of them before the script fails. Node.js also reports the 13 paths that it tries for each ./file.js, and these reports filled the pipe to the watcher.

## `node verify-watch.mjs broken-commonjs --watch`

```
vpx --watch restarted after the last of many files in a CommonJS package was corrected
```

## `VP_NODE_VERSION=24.22.1 node verify-watch.mjs broken-commonjs --watch`

```
vpx --watch restarted after the last of many files in a CommonJS package was corrected
```
