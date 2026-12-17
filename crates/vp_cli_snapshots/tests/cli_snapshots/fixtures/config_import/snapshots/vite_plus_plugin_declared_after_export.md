# vite_plus_plugin_declared_after_export

A plugin function declared after the default export must not force config
evaluation before the build script generates the imported file.

## `vp run build`

```
$ vpt write-file dist/not-built.js "export {};" ⊘ cache disabled
```

## `vpt stat-file dist/not-built.js --assert file`

```
dist/not-built.js: file
```
