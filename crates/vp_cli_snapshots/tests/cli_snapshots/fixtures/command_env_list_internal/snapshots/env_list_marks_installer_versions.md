# env_list_marks_installer_versions

The runtime and pinned pnpm the installer keeps for itself are reported as internal, unlike versions installed on the user's behalf.

## `vpt write-file $VP_HOME/js_runtime/node/24.24.0/bin/node seed`


## `vpt write-file $VP_HOME/js_runtime/node/20.18.0/bin/node seed`


## `vpt write-file $VP_HOME/package_manager/pnpm/.verified-v1/10.34.10/00000000000000000000000000000000/pnpm/bin/pnpm seed`


## `vpt write-file $VP_HOME/package_manager/pnpm/.verified-v1/10.34.10/00000000000000000000000000000000/pnpm/bin/pnpx seed`


## `vpt write-file $VP_HOME/package_manager/pnpm/10.34.9/pnpm/bin/pnpm seed`


## `vpt write-file $VP_HOME/package_manager/pnpm/10.34.9/pnpm/bin/pnpx seed`


## `vp env list --json`

installer-internal versions carry internal: true

```
{
  "node": [
    {
      "version": "20.18.0",
      "current": true,
      "default": false,
      "internal": false
    },
    {
      "version": "24.24.0",
      "current": false,
      "default": false,
      "internal": true
    }
  ],
  "package_managers": {
    "bun": [],
    "npm": [],
    "pnpm": [
      {
        "version": "10.34.9",
        "current": false,
        "default": false,
        "internal": false
      },
      {
        "version": "10.34.10",
        "current": false,
        "default": false,
        "internal": true
      }
    ],
    "yarn": []
  }
}
```

## `vp env list`

the text listing marks them internal too

```
VITE+ - The Unified Toolchain for the Web

Node.js
  * <version> current
  * <version> internal

npm
  No versions installed.

pnpm
  * 10.34.9
  * 10.34.10 internal

Yarn
  No versions installed.

Bun
  No versions installed.

note: Run `vp env clean` to free disk space from unused managed runtimes and package manager caches.
```
