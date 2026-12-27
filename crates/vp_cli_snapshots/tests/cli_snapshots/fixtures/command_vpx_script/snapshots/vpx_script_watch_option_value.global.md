# vpx_script_watch_option_value

The separate value of a Node.js option before --watch is not the script, for vpx and for oxc-node's watcher, which then sees the --env-file after it and reruns the script when that file changes.

## `node verify-watch.mjs env-test-timeout`

```
vpx --test-timeout 60000 --watch --env-file=.env restarted after the env file changed
```

## `VP_NODE_VERSION=26.12.1 node verify-watch.mjs env-process-timeout`

Node.js 26 adds --process-timeout

```
vpx --process-timeout <duration> --watch --env-file=.env restarted after the env file changed
```
