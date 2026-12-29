# global_install_tip_vite_plus

`vp install -g` refuses `vite-plus`, so the tip names `vp upgrade`. The registry serves a small `vite-plus` with the commands of the real package.

## `npm install -g vite-plus`

```
note: To update the global Vite+ CLI, run `vp upgrade`.

added 1 package in <duration>
note: 'vpr' is a Vite+ default shim; the npm-installed copy is not linked.
note: 'vpx' is a Vite+ default shim; the npm-installed copy is not linked.
```

## `npm install -g vite-plus@latest`

```
note: To update the global Vite+ CLI, run `vp upgrade`.

changed 1 package in <duration>
note: 'vpr' is a Vite+ default shim; the npm-installed copy is not linked.
note: 'vpx' is a Vite+ default shim; the npm-installed copy is not linked.
```

## `npm install -g vite-plus@latest --silent`

No tip with --silent.

```
note: 'vpr' is a Vite+ default shim; the npm-installed copy is not linked.
note: 'vpx' is a Vite+ default shim; the npm-installed copy is not linked.
```

## `PNPM_HOME=${workspace}/pnpm-home PATH=${workspace}/pnpm-home/bin${PATH_SEPARATOR}${PATH} pnpm add -g vite-plus@latest`

```
note: To update the global Vite+ CLI, run `vp upgrade`.

global:
 vite-plus 1.0.0

Done in <duration> using pnpm <version>
```

## `bun add -g vite-plus`

```
note: To update the global Vite+ CLI, run `vp upgrade`.
bun add <version> (<hash>)

installed vite-plus@1.0.0 with binaries:
 - vp
 - vpr
 - vpx

1 package installed [<duration>]
```
