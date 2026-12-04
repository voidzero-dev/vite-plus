# command_version_system_first

In system-first mode, as VP_ENV_FORBIDDEN=1 installs it, `vp --version` reports the system Node.js and pnpm that commands run, not the versions that the project pins.

## `node setup-system-tools.cjs`


## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} node version-environment.cjs`

Managed mode reports the pinned versions.

```
Environment:
  Package manager  pnpm <version>
  Node.js          <version> (.node-version)
```

## `vp env off`

```
VITE+ - The Unified Toolchain for the Web

✓ Node.js and package-manager management set to system-first.

Selected commands and shims will now prefer system tools, falling back to managed tools.

Run `vp env on` to always use Vite+ managed tools.
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 node version-environment.cjs --assert-system`

System-first mode reports the system Node.js first on PATH and the system pnpm version, without a source suffix.

```
Environment:
  Package manager  pnpm <version>
  Node.js          <version>
The rows report the system Node.js and pnpm.
```

## `PATH=${workspace}/system-bin${PATH_SEPARATOR}${VP_HOME}/bin${PATH_SEPARATOR}${PATH} VP_ENV_FORBIDDEN=1 VP_NODE_DIST_MIRROR=http://127.0.0.1:1 NPM_CONFIG_REGISTRY=http://127.0.0.1:1 vp install`

Commands run that system pnpm, not the pinned version.

```
VITE+ - The Unified Toolchain for the Web

system pnpm install
```
