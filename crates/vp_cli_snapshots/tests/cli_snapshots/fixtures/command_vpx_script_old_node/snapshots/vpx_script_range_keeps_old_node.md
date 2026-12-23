# vpx_script_range_keeps_old_node

A project range reuses the installed Node.js even when it is too old for script mode, so the error says how to install a newer one.

## `node link-node.mjs 24.3.0`


## `VP_HOME=${workspace}/home vpx ./a.ts`

**Exit code:** 1

```
error: Running scripts with vpx requires Node.js ^22.18.0 || ^24.11.0 || >=26.0.0 (current: <version>)
hint: Run `vp env install 24` to install a newer release. If that changes nothing, `vp env current node` shows where the version is set.
```
