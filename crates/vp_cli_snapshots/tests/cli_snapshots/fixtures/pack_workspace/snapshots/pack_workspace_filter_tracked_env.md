# pack_workspace_filter_tracked_env

A cached script with --filter tracks only the env prefixes of the packages that it builds.

## `VITE_PACK_FOO=one B_FOO=one vp run build:a`

builds only package a

```
$ vp pack --filter a --logLevel silent
ℹ Build start
```

## `VITE_PACK_FOO=one B_FOO=two vp run build:a`

B_ is the env prefix of package b, which is not built: cache hit

```
$ vp pack --filter a --logLevel silent ◉ cache hit, replaying
ℹ Build start

---
vp run: cache hit, <duration> saved.
```

## `VITE_PACK_FOO=two B_FOO=two vp run build:a`

package a uses the default env prefixes: cache miss

```
$ vp pack --filter a --logLevel silent ○ cache miss: env 'VITE_PACK_FOO' changed, executing
ℹ Build start
ℹ Cleaning <n> files
```
