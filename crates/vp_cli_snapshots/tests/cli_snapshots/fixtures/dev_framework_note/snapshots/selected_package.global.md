# selected_package

Only the selected package determines the hint, even when the caller has a dev script.

## `vpt cp vite.config.ts app/vite.config.ts`


## `vpt write-file vite.config.ts 'export default { defaultPackage: '\''./app'\'' };'`


## `vpt json-edit package.json scripts.dev 'astro dev'`


## `vp dev`

The default package uses Nuxt and has no dev script.

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: vp dev: using ./app (defaultPackage in vite.config.ts)
note: `vp dev` starts Vite. To start Nuxt, run `vp exec nuxt dev` in `<workspace>/app`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: vp dev: using ./app (defaultPackage in vite.config.ts)
note: `vp dev` starts Vite. To start Nuxt, run `vp exec nuxt dev` in `<workspace>/app`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt json-edit app/package.json scripts.dev 'nuxt dev --open'`


## `vp -C app dev`

The app's dev script takes precedence over the Nuxt CLI.

**→ expect-milestone:** `dev-server:ready`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vp run dev` in `<workspace>/app`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
```

**← write-line:** `q`

```
VITE+ - The Unified Toolchain for the Web

note: `vp dev` starts Vite. To use the package's dev script, run `vp run dev` in `<workspace>/app`.

  VITE+ <version>  ready in <duration>

  ➜  Local:   http://127.0.0.1:<port>/
  ➜  press h + enter to show help
q
```

## `vpt grep-file app/vite-argv.json '["dev"]'`

```
app/vite-argv.json: found "[\"dev\"]"
```
