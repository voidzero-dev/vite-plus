# install_yarn_corepack_hash

## `vpt rm -rf $VP_HOME/package_manager/yarn/.cache-v1/4.17.1 $VP_HOME/package_manager/yarn/4.17.1.lock`

Ensure the Corepack-pinned Yarn version is not cached


## `vpt write-file .npmrc @yarnpkg:registry=http://127.0.0.1:1/ignored/`

The project registry for @yarnpkg must not select the managed Yarn CLI


## `vpt stat-file $VP_HOME/package_manager/yarn/.cache-v1/4.17.1 --assert missing`

Yarn 4.17.1 is not in the cache

```
<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>: missing
```

## `vp install`

A first install accepts the hash that Corepack wrote

```
VITE+ - The Unified Toolchain for the Web

➤ YN0000: · Yarn <version>
➤ YN0000: ┌ Resolution step
➤ YN0000: └ Completed
➤ YN0000: ┌ Fetch step
➤ YN0000: └ Completed
➤ YN0000: ┌ Link step
➤ YN0000: └ Completed
➤ YN0000: · Done in <duration>
```

## `node verify-cache.cjs`

The cached Yarn CLI matches the pin and uses the cache key for the pin and trusted registry

```
<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>/p-<key>/yarn/bin/yarn.js: file
```
