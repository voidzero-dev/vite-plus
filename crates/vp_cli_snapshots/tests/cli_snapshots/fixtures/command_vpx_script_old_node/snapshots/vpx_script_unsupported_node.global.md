# vpx_script_unsupported_node

Script mode explains the supported Node.js range instead of failing inside the loader.

## `vpx ./a.ts`

**Exit code:** 1

```
error: Running scripts with vpx requires Node.js ^22.18.0 || ^24.11.0 || >=26.0.0 (current: <version>)
hint: Run `vp env install 22` to install a newer release. If that changes nothing, `vp env current node` shows where the version is set.
```
