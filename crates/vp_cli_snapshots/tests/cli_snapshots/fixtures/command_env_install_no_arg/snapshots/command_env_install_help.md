# command_env_install_help

## `vp env install --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp env install [REQUESTS]...

Install a resolved or explicit environment

Arguments:
  [REQUESTS]...  Versions, such as 22 or pnpm@10, or a scope, such as pm

Options:
  -h, --help  Print help

Environment:
  VP_NODE_DIST_MIRROR  Set the Node.js distribution mirror
  VP_PM_REGISTRY       Set the registry for package manager downloads
  VP_DOWNLOAD_TIMEOUT  Set the timeout per download in seconds (default 600)

Examples:
  vp env install          # Install the project environment
  vp env install 22       # Install the latest Node.js 22
  vp env install pnpm@10  # Install a matching pnpm 10.x release

Documentation: https://viteplus.dev/guide/env
```

## `vp env uninstall --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp env uninstall <SPECS>...

Uninstall explicit Node.js or package-manager versions

Arguments:
  <SPECS>...  Node.js version or selector, or an exact version such as pnpm@10.18.0

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/env
```
