# preview_separators_use_default_package

## `vpt cp vite.config.ts web/vite.config.ts`


## `vpt write-file vite.config.ts 'export default { defaultPackage: { preview: '\''./web'\'' } }'`


## `vpt mkdir web/dist`


## `vp preview -- -- --`


## `vpt stat-file web/vite-argv.json --assert file`

```
web/vite-argv.json: file
```
