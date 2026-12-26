# env_default_system_env_forbidden

With VP_ENV_FORBIDDEN=1, only the first `node` on PATH can run. The default `system` must not report a Node.js behind the shim.

## `cd pinned && node ../setup-system.cjs`


## `cd pinned && node ../setup-managers.cjs`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 vp env default system`

The command stores the default, and explains why it does not apply.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system
warn: VP_ENV_FORBIDDEN=1: Vite+ does not manage 'node', but the Vite+ shim comes first on PATH; run `vp env off node` to move the shims after the system tools
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 vp env default node`

```
VITE+ - The Unified Toolchain for the Web

Default Node.js version: system
  VP_ENV_FORBIDDEN=1: Vite+ does not manage 'node', but the Vite+ shim comes first on PATH; run `vp env off node` to move the shims after the system tools
  Set via: <home>/.vite-plus/config.json
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 node --version`

The shim fails for the same reason.

**Exit code:** 1

```
vp: VP_ENV_FORBIDDEN=1: Vite+ does not manage 'node', but the Vite+ shim comes first on PATH; run `vp env off node` to move the shims after the system tools
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 vp env default node`

A system Node.js before the shims runs.

```
VITE+ - The Unified Toolchain for the Web

Default Node.js version: system
  Currently resolves to: <version> (<workspace>/system-bin/node)
  Set via: <home>/.vite-plus/config.json
```

## `PATH=${workspace}/exec-manager${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/system-bin VP_ENV_FORBIDDEN=1 vp env default node`

A manager without a version runs the shim, which fails. The Node.js behind the shim does not run.

```
VITE+ - The Unified Toolchain for the Web

Default Node.js version: system
  The system Node.js at <workspace>/exec-manager/node does not run: vp: VP_ENV_FORBIDDEN=1: Vite+ does not manage 'node', but the Vite+ shim comes first on PATH; run `vp env off node` to move the shims after the system tools
  Set via: <home>/.vite-plus/config.json
```

## `vp env off node`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 vp env default system`

The command does not suggest managed versions, which cannot run.

```
VITE+ - The Unified Toolchain for the Web

✓ Default Node.js version set to system (currently <version>)
```
