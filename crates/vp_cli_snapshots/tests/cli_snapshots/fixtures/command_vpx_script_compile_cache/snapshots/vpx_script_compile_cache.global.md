# vpx_script_compile_cache

vpx keeps the compiled code of a script in the project's node_modules, like oxnode.

## `vpt mkdir node_modules`

```
```

## `vpx ./main.ts`

```
compile cache: node_modules/.cache/oxc-node
```

## `CI=true vpx ./main.ts`

A CI job starts without a cache, so it does not fill one

```
compile cache: off
```

## `node --import vite-plus/register ./main.ts`

Only vpx turns it on

```
compile cache: off
```

## `vp run generate`

```
VITE+ - The Unified Toolchain for the Web

$ vpx ./main.ts
compile cache: node_modules/.cache/oxc-node
```

## `vpt rm -r node_modules/.cache`

```
```

## `vp run generate`

The compiled code is no input of a cached task, so this is a cache hit

```
VITE+ - The Unified Toolchain for the Web

$ vpx ./main.ts ◉ cache hit, replaying
compile cache: node_modules/.cache/oxc-node

---
vp run: cache hit, <duration> saved.
```
