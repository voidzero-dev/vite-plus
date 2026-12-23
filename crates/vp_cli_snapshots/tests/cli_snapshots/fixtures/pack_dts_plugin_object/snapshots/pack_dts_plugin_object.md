# pack_dts_plugin_object

With dts enabled, a single pack.plugins object still runs alongside the declaration build.

## `vp pack`


## `vpt print-file dist/index.mjs`

the plugin replaced the marker

```
// src/index.ts
console.log("from-plugin");
export {};
```

## `vpt stat-file dist/index.d.mts --assert file`

```
dist/index.d.mts: file
```
