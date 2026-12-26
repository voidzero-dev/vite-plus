# help_background_job

A background job must not touch the terminal, or SIGTTOU stops it before help is printed. Interactive Bash enables job control, and `wait` returns 150 if the job stops. The shell's stderr is discarded because Bash versions differ in when they report job status.

## `bash --noprofile --norc -ic 'exec 2>/dev/null; vp --help & wait %1; echo "exit status: $?"'`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp [COMMAND]

Start:
  create      Create a new project from a template
  migrate     Migrate all tools to Vite+
  config      Configure hooks and agent integration
  hooks       Manage the Git hook dispatcher
  staged      Run linters on staged files
  install, i  Install all dependencies, or add packages if package names are provided
  env         Manage Node.js and package managers

Migration:
  Run `vp migrate --no-interactive` before installing vite-plus.
  Use the same command to upgrade an existing Vite+ project.
  For full setup after installation, run `vp migrate --full --no-interactive`.
  Migration covers dependencies, scripts, Vite/Vitest, Oxlint/Oxfmt, and configs.
  Guide: https://viteplus.dev/guide/migrate

Develop:
  dev          Run the development server
  check        Run format, lint, and type checks
  lint         Lint code
  fmt, format  Format code
  test         Run tests
  dotenv       Validate and inspect project environment variables using .env.schema

Execute:
  run    Run tasks (also available as standalone `vpr`)
  exec   Execute a command from local node_modules/.bin
  node   Run plain Node.js (`env exec node`); `vpx <file>` runs TypeScript
  dlx    Execute a package binary without installing it as a dependency
  cache  Manage the task cache

Build:
  build    Build for production
  pack     Build library
  preview  Preview production build

Manage Dependencies:
  add                        Add packages to dependencies
  remove, rm, un, uninstall  Remove packages from dependencies
  update, up                 Update packages
  dedupe                     Deduplicate dependencies by removing older versions
  outdated                   Check for outdated packages
  list, ls                   List installed packages
  why, explain               Show why a package is installed
  info, view, show           View package information from the registry
  link, ln                   Link packages for local development
  unlink                     Unlink packages
  rebuild                    Rebuild native modules
  pm                         Forward a command to the package manager

Maintain:
  toolchain  Show active Vite+ tools, versions, and relationships
  upgrade    Update vp itself to the latest version
  implode    Remove vp and all related data

Documentation: https://viteplus.dev/guide/

Options:
  -V, --version  Print version
  -C <DIR>       Run as if vp was started in <DIR> instead of the current working directory
  -h, --help     Print help
exit status: 0
```
