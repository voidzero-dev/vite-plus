# run_yarn_corepack_hash

## `vpt rm -rf $VP_HOME/package_manager/yarn/.cache-v1/4.17.1 $VP_HOME/package_manager/yarn/4.17.1.lock`

Ensure the Corepack-pinned Yarn version is not cached


## `vpt write-file .npmrc @yarnpkg:registry=http://127.0.0.1:1/ignored/`

The project registry for @yarnpkg must not select the managed Yarn CLI


## `vpt stat-file $VP_HOME/package_manager/yarn/.cache-v1/4.17.1 --assert missing`

Yarn 4.17.1 is not in the cache

```
<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>: missing
```

## `vp run smoke`

A first vp run accepts the hash and runs the task

```
VITE+ - The Unified Toolchain for the Web

$ vpt print yarn hash accepted ⊘ cache disabled
yarn hash accepted
```

## `node verify-cache.cjs`

The cached Yarn CLI matches the pin and uses the cache key for the pin and trusted registry

```
<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>/p-<key>/yarn/bin/yarn.js: file
```

## `vp run smoke`

A second vp run uses the cached Yarn CLI

```
VITE+ - The Unified Toolchain for the Web

$ vpt print yarn hash accepted ⊘ cache disabled
yarn hash accepted
```
