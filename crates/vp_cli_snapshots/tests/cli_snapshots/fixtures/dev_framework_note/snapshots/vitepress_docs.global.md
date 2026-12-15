# vitepress_docs

The docs argument stays relative to the selected package.

## `vpt write-file packages/site/package.json '{"name":"site","devDependencies":{"vitepress":"*"}}'`


## `vpt write-file packages/site/docs/.vitepress/config.ts 'export default {};'`


## `vpt cp vite.config.ts packages/site/vite.config.ts`


## `vpt write-file vite.config.ts 'export default { defaultPackage: '\''./packages/site'\'' };'`


## `vp dev`

VitePress runs from packages/site.

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: vp dev: using ./packages/site (defaultPackage in vite.config.ts)
note: `vp dev` starts Vite. To start VitePress, run `vp -C packages/site exec vitepress dev docs`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: vp dev: using ./packages/site (defaultPackage in vite.config.ts)
note: `vp dev` starts Vite. To start VitePress, run `vp -C packages/site exec vitepress dev docs`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```
