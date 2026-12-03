# cli_helper_message_local

## `vp -h`

show help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp <COMMAND>

Core Commands:
  create         Create a new project from a template
  migrate        Migrate all tools to Vite+
  dev            Run the development server
  build          Build for production
  test           Run tests
  lint           Lint code
  fmt, format    Format code
  check          Run format, lint, and type checks
  pack           Build library
  run            Run tasks
  exec           Execute a command from local node_modules/.bin
  preview        Preview production build
  cache          Manage the task cache
  config         Configure hooks and agent integration
  hooks          Manage the Git hook dispatcher
  staged         Run linters on staged files
  dotenv         Validate and inspect project environment variables using .env.schema
  toolchain      Show Vite+ tool versions and relationships

Migration:
  Run `vp migrate --no-interactive` before installing vite-plus.
  Use the same command to upgrade an existing Vite+ project.
  For full setup after installation, run `vp migrate --full --no-interactive`.
  Migration covers dependencies, scripts, Vite/Vitest, Oxlint/Oxfmt, and configs.
  Manual migration guide: https://viteplus.dev/guide/migrate

Package Manager Commands:
  install    Install all dependencies, or add packages if package names are provided

Options:
  -C <DIR>    Run as if vp was started in <DIR> instead of the current working directory
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/
```

## `vp -V`

show version

```
VITE+ - The Unified Toolchain for the Web

vp <version>

Local vite-plus:
  vite-plus  Not found
```
