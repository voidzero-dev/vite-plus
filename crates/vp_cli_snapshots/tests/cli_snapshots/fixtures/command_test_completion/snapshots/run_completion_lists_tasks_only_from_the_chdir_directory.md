# run_completion_lists_tasks_only_from_the_chdir_directory

## `vpt write-file package.json '{"name":"root","private":true,"scripts":{"review-root":"vpt print root"}}'`


## `vpt write-file web/package.json '{"name":"web","private":true,"scripts":{"review-web":"vpt print web"}}'`


## `vpt write-file node_modules/vite-plus/package.json '{"name":"vite-plus","version":"1.2.0"}'`


## `vpt write-file node_modules/vite-plus/dist/bin.js 'require("node:fs").writeFileSync(__dirname + "/invoked", ""); console.log("local CLI", ...process.argv.slice(2));'`


## `_CLAP_COMPLETE_INDEX=2 vp -- vp run review-`

Lists the script from the current package without starting the local CLI

```
review-root
```

## `vp -- vp -C web run review-`

Lists the tasks of the -C directory

```
review-web
```

## `_CLAP_COMPLETE_INDEX=3 vp -- vp -Cweb run review-`

```
review-web
```

## `_CLAP_COMPLETE_INDEX=3 vp -- vp -C=web run review-`

```
review-web
```

## `vp -- vp -C dev run review-`

`dev` does not exist and names a subcommand: no tasks from the invocation directory

```
```

## `vp -- vp -C missing run review-`

`missing` does not exist: no tasks from the invocation directory

```
```

## `vpt write-file dev/package.json '{"name":"dev","scripts":{"review-dev":"vpt print dev"}}'`


## `vp -- vp -C dev run review-`

An existing directory named after a subcommand selects its own scripts

```
review-dev
```

## `vpt stat-file node_modules/vite-plus/dist/invoked --assert missing`

Completion never invoked the runnable local CLI

```
node_modules/vite-plus/dist/invoked: missing
```

## `VP_COMPLETE=0 vp run review-root`

Explicit task execution still delegates to the local CLI

```
VITE+ - The Unified Toolchain for the Web

local CLI run review-root
```

## `vpt stat-file node_modules/vite-plus/dist/invoked --assert file`

```
node_modules/vite-plus/dist/invoked: file
```
