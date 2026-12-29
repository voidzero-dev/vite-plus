# command_env_dev_engines_runtime_alias

devEngines.runtime.version accepts only semver, as in npm and pnpm. A Node.js alias follows the entry's onFail.

## `vp env current node --json`

the default onFail (error) fails instead of resolving the alias

**Exit code:** 1

```
error: Configuration error: devEngines.runtime.version "lts/*" in <workspace>/package.json is not a valid semver range (see devEngines spec). Use a semver version or range instead, or run `vp env pin lts` in that directory to pin the current LTS version
```

## `VP_ENV_FORBIDDEN=1 vp env current node`

VP_ENV_FORBIDDEN=1 rejects `vp env pin lts`, so the error does not suggest it.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: Configuration error: devEngines.runtime.version "lts/*" in <workspace>/package.json is not a valid semver range (see devEngines spec). Use a semver version or range instead
```

## `node --version`

the node shim reports the same error

**Exit code:** 1

```
vp: Failed to resolve Node version: Configuration error: devEngines.runtime.version "lts/*" in <workspace>/package.json is not a valid semver range (see devEngines spec). Use a semver version or range instead, or run `vp env pin lts` in that directory to pin the current LTS version
vp: Run 'vp env doctor' for diagnostics
```

## `vpt json-edit package.json devEngines.runtime.onFail warn`


## `vp env current node --json`

onFail warn skips the entry with a warning, so engines.node selects the version

```
warn: devEngines.runtime.version "lts/*" in <workspace>/package.json is not a valid semver range (see devEngines spec), ignoring
{
  "node": {
    "version": "22.23.4",
    "source": "engines.node",
    "source_path": "<workspace>/package.json",
    "project_root": "<workspace>",
    "bin_path": "<home>/.vite-plus/js_runtime/node/<version>/bin/node",
    "installed": false,
    "mode": "managed"
  }
}
```

## `vpt json-edit package.json devEngines.runtime.onFail error`


## `vpt write-file .node-version 22.23.4`


## `vp env current node --json`

a valid .node-version selects the version: the invalid devEngines.runtime is only a constraint, so it warns and does not fail

```
warn: devEngines.runtime.version "lts/*" in <workspace>/package.json is not a valid semver range (see devEngines spec), ignoring
{
  "node": {
    "version": "22.23.4",
    "source": ".node-version",
    "source_path": "<workspace>/.node-version",
    "project_root": "<workspace>",
    "bin_path": "<home>/.vite-plus/js_runtime/node/<version>/bin/node",
    "installed": false,
    "mode": "managed"
  }
}
```
