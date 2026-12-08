# run_completion_lists_tasks_only_from_the_chdir_directory

## `vpt write-file package.json '{"name":"root","private":true}'`


## `vpt write-file web/package.json '{"name":"web","private":true}'`


## `vpt write-file node_modules/vite-plus/package.json '{"name":"vite-plus","version":"1.2.0"}'`


## `vpt write-file node_modules/vite-plus/dist/bin.js 'const { name } = JSON.parse(require("fs").readFileSync("package.json", "utf8")); console.log(`review-${name}: task`);'`


## `_CLAP_COMPLETE_INDEX=2 vp -- vp run review-`

Positive control: the local CLI lists the tasks of the current directory

```
review-root
```

## `vp -- vp -C web run review-`

Lists the tasks of the -C directory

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
