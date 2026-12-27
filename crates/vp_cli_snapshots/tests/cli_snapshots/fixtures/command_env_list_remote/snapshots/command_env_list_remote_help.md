# command_env_list_remote_help

## `vp env list-remote --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp env list-remote [OPTIONS] [SCOPE] [PATTERN]

List available Node.js and package-manager versions from registries

Arguments:
  [SCOPE]    Limit output to node, pm, npm, pnpm, yarn, or bun
  [PATTERN]  Filter by version prefix, such as 22 or 22.11, with or without a scope

Options:
  --lts          Show only Node.js LTS versions
  --all          Show all major versions instead of the latest 10
  --json         Output as JSON
  --sort <SORT>  Sort versions from oldest to newest (asc) or newest to oldest (desc)
                 [default: asc]
                 [possible values: asc, desc]
  -h, --help     Print help

Environment:
  VP_NODE_DIST_MIRROR  Set the Node.js distribution mirror
  VP_PM_REGISTRY       Set the registry for package manager version lookups

Examples:
  vp env list-remote          # List Node.js and package manager versions
  vp env list-remote 22       # Match a prefix across all components
  vp env list-remote node 22  # List Node.js versions starting with 22
  vp env list-remote pm       # List package manager versions only
  vp env list-remote pnpm 10  # List pnpm versions starting with 10
  vp env list-remote --lts    # List only Node.js LTS versions

Documentation: https://viteplus.dev/guide/env
```
