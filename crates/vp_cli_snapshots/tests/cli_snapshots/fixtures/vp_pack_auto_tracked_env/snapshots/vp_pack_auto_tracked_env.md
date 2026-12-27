# vp_pack_auto_tracked_env

A cached `vp pack` script gets the variables that match its env prefixes from
the task runner, and the runner adds them to the cache key. As in a direct run,
a variable takes precedence over the same variable in `envFile`.

## `VITE_PACK_FOO=pack-1 APP_FOO=app-1 CJS_FOO=cjs-1 vp run build`

first build

```
$ vp pack --logLevel silent
ℹ Build start
```

## `vpt print-file dist/default/index.mjs`

the default prefixes

```
// src/index.ts
console.log("pack-1", import.meta.env.APP_FOO, import.meta.env.CJS_FOO);
export {};
```

## `vpt print-file dist/custom/index.mjs`

pack.envPrefix

```
// src/index.ts
console.log(import.meta.env.VITE_PACK_FOO, "app-1", import.meta.env.CJS_FOO);
export {};
```

## `vpt print-file dist/custom/index.cjs`

the envPrefix of one format

```
// src/index.ts
console.log({}.env.VITE_PACK_FOO, {}.env.APP_FOO, "cjs-1");
```

## `VITE_PACK_FOO=pack-1 APP_FOO=app-1 CJS_FOO=cjs-1 vp run build`

same env, cache hit

```
$ vp pack --logLevel silent ◉ cache hit, replaying
ℹ Build start

---
vp run: cache hit, <duration> saved.
```

## `VITE_PACK_FOO=pack-1 APP_FOO=app-2 CJS_FOO=cjs-1 vp run build`

an env under a custom prefix changed, cache miss

```
$ vp pack --logLevel silent ○ cache miss: env 'APP_FOO' changed, executing
ℹ Build start
ℹ Cleaning <n> files
```

## `vpt print-file dist/custom/index.mjs`

the new value is in the bundle

```
// src/index.ts
console.log(import.meta.env.VITE_PACK_FOO, "app-2", import.meta.env.CJS_FOO);
export {};
```
