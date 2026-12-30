# command_env_corepack_package_manager

Inspection commands read the version of a pnpm from Corepack without pinning the project.

## `vpt write-file package.json '{ "name": "app" }
'`


## `vpt chmod +x corepack-bin/pnpm`


## `vp env off pnpm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/corepack-bin${PATH_SEPARATOR}${PATH} vp env current pnpm --json`

```
{
  "package_manager": {
    "name": "pnpm",
    "version": "<version>",
    "source": "system PATH",
    "bin_paths": {
      "pnpm": "<workspace>/corepack-bin/pnpm"
    },
    "installed": true,
    "mode": "system_first"
  }
}
```

## `vpt print-file package.json`

current should not change it

```
{ "name": "app" }
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/corepack-bin${PATH_SEPARATOR}${PATH} node print-doctor-configuration.cjs pnpm`

```
Configuration
  ✓ Package manager   system-first mode

PATH
  ✓ vp                ~/.vite-plus/bin/vp
  ✓ Shim dir          ~/.vite-plus/bin
  ✓ pnpm              <workspace>/corepack-bin/pnpm (system)
  ✓ pnpx              ~/.vite-plus/fallback-bin/pnpx (vp shim)
  ✓ pn                ~/.vite-plus/fallback-bin/pn (vp shim)
  ✓ pnx               ~/.vite-plus/fallback-bin/pnx (vp shim)

Package Manager Resolution
    Source            system PATH
    Version           pnpm@10.18.0
  ✓ PM binary         <workspace>/corepack-bin/pnpm
```

## `vpt print-file package.json`

doctor should not change it

```
{ "name": "app" }
```
