# selected_task

The picker selects a Nuxt package with a configured dev task. Keep its custom flags by suggesting the task.

## `vpt write-file pnpm-workspace.yaml 'packages:
  - app
  - other
'`


## `vpt write-file other/package.json '{"name":"other","private":true}'`


## `vpt touch-file other/index.html`


## `vpt write-file app/vite.config.ts 'import base from '\''../vite.config.ts'\'';
export default { ...base, run: { tasks: { dev: { command: '\''nuxt dev --open'\'' } } } };
'`


## `vp dev`

**→ expect-milestone:** `package-select::0`

```
VITE+ - The Unified Toolchain for the Web

Select a package to dev (↑/↓, Enter to run, type to search):

  › nuxt-app   app
    other      other
    astro-site .
```

**← write:** `nuxt-app`

**→ expect-milestone:** `package-select:nuxt-app:0`

```
VITE+ - The Unified Toolchain for the Web

Select a package to dev (↑/↓, Enter to run, type to search): nuxt-app

  › nuxt-app app
```

**← write-key:** `enter`

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

Selected package: nuxt-app (app)
Tip: run this directly with `vp -C app dev`
note: `vp dev` starts Vite. To use the package's dev task, run `vp run dev` in `<workspace>/app`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

Selected package: nuxt-app (app)
Tip: run this directly with `vp -C app dev`
note: `vp dev` starts Vite. To use the package's dev task, run `vp run dev` in `<workspace>/app`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```
