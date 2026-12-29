# env_forbidden_rejects_managed_commands

VP_ENV_FORBIDDEN=1 rejects the `vp env` commands that only apply to managed Node.js or package managers, before they change a setting or an install. The forms that display or clear a setting still run.

## `vpt write-file $VP_HOME/config.json '{"nodeShimMode":"system_first"}'`


## `vpt write-file $VP_HOME/js_runtime/node/22.0.0/bin/node fake`


## `vpt write-file $VP_HOME/package_manager/pnpm/10.0.0/pnpm/bin/pnpm.cjs fake`


## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env use 22.0.0`

A session override would select a managed Node.js.

**Exit code:** 1

```
error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env use` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env use`

So would the project version.

**Exit code:** 1

```
error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env use` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env install 22.0.0`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env install` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env uninstall 22.0.0`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env uninstall` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env uninstall pnpm@10.0.0`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env uninstall` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env clean`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env clean` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env list-remote`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env list-remote` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env on`

Managed mode would put the shims first, where VP_ENV_FORBIDDEN=1 makes them fail.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env on` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env default 22.0.0`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env default <version>` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env default pnpm@10.0.0`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env default <version>` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env default system pnpm@10.0.0`

The default `system` alone is accepted, but the pnpm version is not.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env default <version>` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env pin 22.0.0`

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env pin <version>` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env exec --node 22.0.0 node --version`

**Exit code:** 1

```
error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env exec --node|--npm|--package-manager` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env exec --npm 11.0.0 npm --version`

**Exit code:** 1

```
error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env exec --node|--npm|--package-manager` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env exec --package-manager pnpm@10.0.0 pnpm --version`

**Exit code:** 1

```
error: VP_ENV_FORBIDDEN=1: Vite+ does not manage Node.js or package managers, so `vp env exec --node|--npm|--package-manager` is not available. Use the tools on PATH, or unset VP_ENV_FORBIDDEN
```

## `vpt print-file $VP_HOME/config.json`

`on` and `default` did not write config.json.

```
{"nodeShimMode":"system_first"}
```

## `vpt stat-file $VP_HOME/js_runtime/node/22.0.0/bin/node $VP_HOME/package_manager/pnpm/10.0.0/pnpm/bin/pnpm.cjs --assert file`

`uninstall` and `clean` kept the managed installs.

```
<home>/.vite-plus/js_runtime/node/<version>/bin/node: file
<home>/.vite-plus/package_manager/pnpm/<version>/pnpm/bin/pnpm.cjs: file
```

## `vpt stat-file $VP_HOME/.session-node-version --assert missing`

`use` wrote no session override.

```
<home>/.vite-plus/.session-node-version: missing
```

## `vpt print-file .node-version`

`pin` kept the project version.

```
20.20.2
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env list node`

No tip suggests `vp env clean`.

```
VITE+ - The Unified Toolchain for the Web

Node.js
  * <version>
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env off node`

No tip suggests `vp env on`.

```
VITE+ - The Unified Toolchain for the Web

✓ Node.js management set to system-first.

Selected commands and shims will now prefer system tools.
```

## `PATH=${VP_HOME}/bin VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env which node`

No tip suggests `vp env install`.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: node not found
Node.js <version> is not installed.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env default node`

A component without a version displays its default.

```
VITE+ - The Unified Toolchain for the Web

No default Node.js version configured.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env default pnpm`

```
VITE+ - The Unified Toolchain for the Web

Default pnpm version: not configured
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env default --unset`

```
VITE+ - The Unified Toolchain for the Web

Cleared selected environment defaults.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env pin`

Without a version, the pin is displayed.

```
VITE+ - The Unified Toolchain for the Web

Pinned version: 20.20.2
  Source: <workspace>/.node-version

No package manager pinned.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env pin --unpin`

```
VITE+ - The Unified Toolchain for the Web

✓ Removed .node-version from <workspace>
No package.json found at package.json. No changes made.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env pin`

No tip suggests `vp env pin <version>`.

```
VITE+ - The Unified Toolchain for the Web

No version pinned.

No package manager pinned.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env use --unset`

```
Reverted selected components to project environment resolution
```

## `vpt write-file package.json '{"packageManager":"pnpm@10.18.0"}'`


## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env which pnpm`

`vp install` cannot download the package manager.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: pnpm not found
pnpm <version> is not installed.
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env exec`

The usage does not show `--node`.

**Exit code:** 1

```
vp env exec: missing command to execute
Usage: vp env exec <command> [args...]
```

## `VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env exec unknown-tool`

`--node` is rejected.

**Exit code:** 1

```
vp env exec: only shim tools can run with VP_ENV_FORBIDDEN=1
Usage: vp env exec <command> [args...]

For example:
  vp env exec node script.js
  vp env exec npm install
```

## `VP_ENV_FORBIDDEN=true VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp env use 22.0.0 --no-install`

Only the exact value 1 rejects the command.

```
Using Node.js <version> (resolved from 22.0.0)
```
