# command_version_system_first

In system-first mode, `vp --version` reports the system Node.js and reads package manager metadata without running pnpm or Yarn. It keeps the project selection when a launcher can switch versions.

## `node setup-system-tools.cjs`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} node version-environment.cjs managed`

Managed mode reports the pinned Node.js and the lockfile's pnpm.

```
Environment:
  Package manager  pnpm default
  Node.js          <version> (.node-version)
managed: the rows match
```

## `vp env off`

```
VITE+ - The Unified Toolchain for the Web

✓ Node.js and package-manager management set to system-first.

Selected commands and shims will now prefer system tools, falling back to managed tools.

Run `vp env on` to always use Vite+ managed tools.
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 node version-environment.cjs system`

System-first mode reports the system Node.js first on PATH and the version in the system pnpm manifest, without a source suffix.

```
Environment:
  Package manager  pnpm <version>
  Node.js          <version>
system: the rows match
```

## `vpt write-file package.json '{"name":"command-version-system-first","private":true,"devEngines":{"packageManager":{"name":"pnpm","version":"11.22.0","onFail":"download"}}}'`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 node version-environment.cjs devEngines`

pnpm can switch to the version selected by devEngines.packageManager.

```
Environment:
  Package manager  pnpm <version>
  Node.js          <version>
devEngines: the rows match
```

## `vpt write-file package.json '{"name":"command-version-system-first","private":true}'`


## `vpt rm pnpm-lock.yaml`


## `vpt write-file .yarnrc.yml 'yarnPath: ./project-yarn.cjs'`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 node version-environment.cjs yarnPath`

With yarnPath, the launcher version cannot identify the Yarn release that runs.

```
Environment:
  Package manager  yarn default
  Node.js          <version>
yarnPath: the rows match
```

## `vpt rm .yarnrc.yml`


## `vpt write-file package.json '{"name":"command-version-system-first","private":true,"packageManager":"pnpm@10.18.0"}'`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 node version-environment.cjs pinned`

pnpm switches to the version that packageManager pins, so that pin is reported.

```
Environment:
  Package manager  pnpm <version>
  Node.js          <version>
pinned: the rows match
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp install`

Commands run that system pnpm.

```
VITE+ - The Unified Toolchain for the Web

system pnpm install
```
