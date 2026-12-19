# run_completion_without_runtime

## `vpt write-file package.json '{"name":"app","scripts":{"check:types":"vpt print types"}}'`


## `vpt write-file vite.config.ts 'export default { run: { bail: process.env.CI === "true", tasks: { "check:docs": { command: "vpt print docs" } } } }'`


## `vp -- vp run check:`

A dynamic run.bail still allows completion of literal tasks and package scripts without Node.js

```
check:docs
check:types
```

## `vpt write-file vite.config.ts 'const command = "vp test"; export default { run: { tasks: { "check:docs": "vp build", "check:unit": { command } } } }'`


## `vp -- vp run check:`

A variable in check:unit leaves check:docs and check:types available

```
check:docs
check:types
```

## `vpt write-file vite.config.ts 'export default () => ({ run: { tasks: { "check:docs": { command: "vpt print docs" } } } })'`


## `vp -- vp run check:`

A factory with a single literal return exposes its tasks without running the factory

```
check:docs
check:types
```

## `vpt write-file vite.config.ts 'export default () => ({ run: { tasks: process.env.CI ? { "check:dynamic": "vpt print dynamic" } : {} } })'`


## `vp -- vp run check:`

A task list that depends on the environment leaves only package.json scripts

```
check:types
```

## `vp -- vp run check:d`

Unknown task names produce no output and a successful exit

```
```

## `vpt stat-file $VP_HOME/js_runtime/node --assert missing`

```
<home>/.vite-plus/js_runtime/node: missing
```

## `vpt stat-file $VP_HOME/package_manager --assert missing`

```
<home>/.vite-plus/package_manager: missing
```
