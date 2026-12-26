# auto_selected_package

Run the suggested command from the workspace root and check the child script arguments.

## `vpt write-file pnpm-workspace.yaml 'packages:
  - apps/*
'`


## `vpt json-edit package.json scripts.dev 'node wrong-package.js'`


## `vpt write-file 'apps/my app/package.json' '{"name":"web","scripts":{"dev":"node check.cjs --mode staging"}}'`


## `vpt write-file 'apps/my app/check.cjs' 'console.log(process.argv.slice(2).join(" "));'`


## `vpt cp vite.config.ts 'apps/my app/vite.config.ts'`


## `vp dev`

Only one workspace member has a Vite config.

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

Selected package: web (apps/my app)
Tip: run this directly with `vp -C apps/my app dev`
note: `vp dev` starts Vite. To use the package's dev script, run `vpr -C "apps/my app" dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

Selected package: web (apps/my app)
Tip: run this directly with `vp -C apps/my app dev`
note: `vp dev` starts Vite. To use the package's dev script, run `vpr -C "apps/my app" dev`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpr -C 'apps/my app' dev`

```
~/apps/my app$ node check.cjs --mode staging ⊘ cache disabled
--mode staging
```
