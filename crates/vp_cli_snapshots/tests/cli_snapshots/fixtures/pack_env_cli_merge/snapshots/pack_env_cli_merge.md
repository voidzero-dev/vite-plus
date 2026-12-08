# pack_env_cli_merge

The --env flags add variables to pack.env.
When a key appears in both places, the flag supplies its value.

## `vp pack --logLevel silent`

```
ℹ Build start
```

## `vpt print-file dist/index.mjs`

```
// src/index.ts
console.log("config-value", process.env.FROM_CLI, "config-shared");
export {};
```

## `vp pack --logLevel silent --env.FROM_CLI=cli-value --env.SHARED=cli-shared`

```
ℹ Build start
ℹ Cleaning <n> files
```

## `vpt print-file dist/index.mjs`

```
// src/index.ts
console.log("config-value", "cli-value", "cli-shared");
export {};
```
