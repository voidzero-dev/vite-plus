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

## `vp help i`

show the package manager override through the install alias

```
Install all dependencies, or add packages if package names are provided

Usage: vp install [OPTIONS] [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

Arguments:
  [PACKAGES]...           Packages to add (if provided, acts as `vp add`)
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  -P, --prod                       Skip devDependencies, or save new packages to dependencies
  -D, --dev                        Include devDependencies, or save new packages there
      --no-optional                Do not install optionalDependencies
      --frozen-lockfile            Fail if lockfile needs to be updated (CI mode)
      --no-frozen-lockfile         Allow lockfile updates (opposite of --frozen-lockfile)
      --lockfile-only              Only update lockfile, don't install
      --prefer-offline             Use cached packages when available
      --offline                    Only use packages already in cache
  -f, --force                      Force reinstall all dependencies
      --ignore-scripts             Do not run lifecycle scripts
      --no-lockfile                Don't read or generate lockfile
      --fix-lockfile               Fix broken lockfile entries (pnpm and yarn@4+ only)
      --shamefully-hoist           Hoist dependencies (pnpm, Bun <version>+)
      --resolution-only            Re-run resolution for peer dependency analysis (pnpm only)
      --silent                     Suppress output (silent mode)
      --filter <PATTERN>           Filter packages in monorepo (can be used multiple times)
  -w, --workspace-root             Install in workspace root only
  -E, --save-exact                 Save exact version (only when adding packages)
      --save-peer                  Save to peerDependencies (only when adding packages)
  -O, --save-optional              Save to optionalDependencies (only when adding packages)
      --save-catalog               Save the new dependency to the default catalog (only when adding packages)
  -g, --global                     Install globally (requires package names)
      --node <NODE>                Node.js version to use for global installation (only with -g)
      --concurrency <CONCURRENCY>  Number of global package installs to run in parallel (only with -g)
  -h, --help                       Print help

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)
```

## `vp pm view --help`

```
View package information from the registry

Usage: vp pm view [OPTIONS] <PACKAGE> [FIELD] [-- <PASS_THROUGH_ARGS>...]

Arguments:
  <PACKAGE>               Package name with optional version
  [FIELD]                 Specific field to view
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
      --json  Output in JSON format
  -h, --help  Print help

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)
```
