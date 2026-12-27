# vpx_script_setup_file_runs_once

The package of esm/setup.ts makes it an ES module, and the file has no import or export that says so. The file that --import loaded does not run again when a compiled file requires it.

## `vpx --import ./esm/setup.ts ./setup-main.ts`

On Node.js 22.23.4

```
main
setup
```

## `VP_NODE_VERSION=24.11.0 vpx --import ./esm/setup.ts ./setup-main.ts`

With the off-thread hooks

```
main
setup
```

## `VP_NODE_VERSION=24.22.1 vpx --import ./esm/setup.ts ./setup-main.ts`

```
main
setup
```
