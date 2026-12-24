# command_env_package_manager_session_provenance

## `vp env use npm@10.9.4 --no-install`


## `vpt write-file $VP_HOME/package_manager/npm/.cache-v1/10.9.4/$VPT_REGISTRY_KEY/npm/bin/npm '#'\!'/bin/sh
'`


## `vpt chmod +x $VP_HOME/package_manager/npm/.cache-v1/10.9.4/$VPT_REGISTRY_KEY/npm/bin/npm`


## `vp env current npm --json`

current reports the package-manager session file path

```
{
  "package_manager": {
    "name": "npm",
    "version": "<version>",
    "source": ".session-npm-version",
    "source_path": "<home>/.vite-plus/.session-npm-version",
    "bin_paths": {
      "npm": "<home>/.vite-plus/package_manager/npm/.cache-v1/<version>/r-<key>/npm/bin/npm",
      "npx": "<home>/.vite-plus/package_manager/npm/.cache-v1/<version>/r-<key>/npm/bin/npx"
    },
    "installed": false,
    "mode": "managed"
  }
}
```

## `vp env which npm`

which reports the package-manager session file as its source

```
VITE+ - The Unified Toolchain for the Web

<home>/.vite-plus/package_manager/npm/.cache-v1/<version>/r-<key>/npm/bin/npm
  Package:    npm@10.9.4
  Source:     <home>/.vite-plus/.session-npm-version
```
