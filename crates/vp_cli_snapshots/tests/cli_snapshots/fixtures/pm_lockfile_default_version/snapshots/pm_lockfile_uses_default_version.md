# pm_lockfile_uses_default_version

A lockfile selects only the package-manager family, so the configured default supplies the version without a registry lookup.

## `vp env default pnpm@10.18.0 --no-install`


## `vp env default yarn@4.12.0 --no-install`


## `vp env default bun@1.3.11 --no-install`


## `vpt touch-file pnpm-lock.yaml`


## `vp env current pnpm --json`

pnpm-lock.yaml uses the pnpm default

```
{
  "package_manager": {
    "name": "pnpm",
    "version": "<version>",
    "source": "default",
    "project_root": "<workspace>",
    "bin_paths": {
      "pnpm": "<home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpm",
      "pnpx": "<home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpx"
    },
    "installed": false,
    "mode": "managed"
  }
}
```

## `vp env current pm --json`

The selected manager keeps the project root that the lockfile identified

```
{
  "package_manager": {
    "name": "pnpm",
    "version": "<version>",
    "source": "default",
    "project_root": "<workspace>",
    "bin_paths": {
      "pnpm": "<home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpm",
      "pnpx": "<home>/.vite-plus/package_manager/pnpm/.cache-v1/<version>/r-<key>/pnpm/bin/pnpx"
    },
    "installed": false,
    "mode": "managed"
  }
}
```

## `vpt rm pnpm-lock.yaml`


## `vpt touch-file yarn.lock`


## `vp env current yarn --json`

yarn.lock uses the Yarn default

```
{
  "package_manager": {
    "name": "yarn",
    "version": "<version>",
    "source": "default",
    "project_root": "<workspace>",
    "bin_paths": {
      "yarn": "<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>/r-<key>/yarn/bin/yarn",
      "yarnpkg": "<home>/.vite-plus/package_manager/yarn/.cache-v1/<version>/r-<key>/yarn/bin/yarnpkg"
    },
    "installed": false,
    "mode": "managed"
  }
}
```

## `vpt rm yarn.lock`


## `vpt touch-file bun.lock`


## `vp env current bun --json`

bun.lock uses the Bun default

```
{
  "package_manager": {
    "name": "bun",
    "version": "<version>",
    "source": "default",
    "project_root": "<workspace>",
    "bin_paths": {
      "bun": "<home>/.vite-plus/package_manager/bun/.cache-v1/<version>/r-<key>/bun/bin/bun",
      "bunx": "<home>/.vite-plus/package_manager/bun/.cache-v1/<version>/r-<key>/bun/bin/bunx"
    },
    "installed": false,
    "mode": "managed"
  }
}
```
