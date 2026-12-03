# cli_helper_message

## `vp -h`

show help message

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
```

## `vp -V`

show version

```
VITE+ - The Unified Toolchain for the Web

vp <version>

Local vite-plus:
  vite-plus  <version>

Tools:
  vite      <version>
  rolldown  <version>
  vitest    <version>
  oxfmt     <version>
  oxlint    <version>
  tsrs      <version>
  tsdown    <version>
  varlock   <version>

Environment:
  Package manager  Not found
  Node.js          <version>
```

## `vp install -h`

show install help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp install [OPTIONS] [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

Install all dependencies, or add packages if package names are provided

Arguments:
  [PACKAGES]...           Packages to add (if provided, acts as `vp add`)
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  -P, --prod                   Skip devDependencies, or save new packages to dependencies
  -D, --dev                    Include devDependencies, or save new packages there
  --no-optional                Do not install optionalDependencies
  --frozen-lockfile            Fail if lockfile needs to be updated (CI mode)
  --no-frozen-lockfile         Allow lockfile updates (opposite of --frozen-lockfile)
  --lockfile-only              Only update lockfile, don't install
  --prefer-offline             Use cached packages when available
  --offline                    Only use packages already in cache
  -f, --force                  Force reinstall all dependencies
  --ignore-scripts             Do not run lifecycle scripts
  --no-lockfile                Don't read or generate lockfile
  --fix-lockfile               Fix broken lockfile entries (pnpm and yarn@4+ only)
  --shamefully-hoist           Hoist dependencies (pnpm, Bun <version>+)
  --resolution-only            Re-run resolution for peer dependency analysis (pnpm only)
  --silent                     Suppress output (silent mode)
  --filter <PATTERN>           Filter packages in monorepo (can be used multiple times)
  -w, --workspace-root         Install in workspace root only
  -E, --save-exact             Save exact version (only when adding packages)
  --save-peer                  Save to peerDependencies (only when adding packages)
  -O, --save-optional          Save to optionalDependencies (only when adding packages)
  --save-catalog               Save the new dependency to the default catalog (only when adding packages)
  -g, --global                 Install globally (requires package names)
  --node <NODE>                Node.js version to use for global installation (only with -g)
  --concurrency <CONCURRENCY>  Number of global package installs to run in parallel (only with -g)
  -h, --help                   Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp add -h`

show add help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp add [OPTIONS] <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

Add packages to dependencies

Arguments:
  <PACKAGES>...           Packages to add
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  -P, --save-prod                     Save to `dependencies` (default)
  -D, --save-dev                      Save to `devDependencies`
  --save-peer                         Save to `peerDependencies` and `devDependencies`
  -O, --save-optional                 Save to `optionalDependencies`
  -E, --save-exact                    Save exact version rather than semver range
  --save-catalog-name <CATALOG_NAME>  Save the new dependency to the specified catalog name
  --save-catalog                      Save the new dependency to the default catalog
  --allow-build <NAMES>               A list of package names allowed to run postinstall
  --ignore-scripts                    Do not run lifecycle scripts
  --no-optional                       Do not install optionalDependencies
  --frozen-lockfile                   Don't update lockfile
  --no-frozen-lockfile                Allow lockfile updates
  --lockfile-only                     Only update lockfile, don't install
  --prefer-offline                    Use cached packages when available
  --offline                           Only use packages already in cache
  -f, --force                         Force reinstall all dependencies
  --no-lockfile                       Don't read or generate lockfile
  --shamefully-hoist                  Hoist dependencies (pnpm, Bun <version>+)
  --silent                            Suppress Vite+ output and enable native silent mode where supported
  --filter <PATTERN>                  Filter packages in monorepo (can be used multiple times)
  -w, --workspace-root                Add to workspace root
  --workspace                         Only add if package exists in workspace (pnpm-specific)
  -g, --global                        Install globally
  --node <NODE>                       Node.js version to use for global installation (only with -g)
  --concurrency <CONCURRENCY>         Number of global package installs to run in parallel (only with -g)
  -h, --help                          Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp remove -h`

show remove help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp remove [OPTIONS] <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

Remove packages from dependencies

Arguments:
  <PACKAGES>...           Packages to remove
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  -D, --save-dev        Only remove from `devDependencies` (pnpm-specific)
  -O, --save-optional   Only remove from `optionalDependencies` (pnpm-specific)
  -P, --save-prod       Only remove from `dependencies` (pnpm-specific)
  --filter <PATTERN>    Filter packages in monorepo (can be used multiple times)
  -w, --workspace-root  Remove from workspace root
  -r, --recursive       Remove recursively from all workspace packages
  -g, --global          Remove global packages
  --dry-run             Preview what would be removed without actually removing (only with -g)
  -h, --help            Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp update -h`

show update help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp update [OPTIONS] [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

Update packages

Arguments:
  [PACKAGES]...           Packages to update (optional - updates all if omitted)
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  -L, --latest                 Update to the latest versions, ignoring version ranges
  -g, --global                 Update global packages
  --concurrency <CONCURRENCY>  Number of global package updates to run in parallel (only with -g)
  --reinstall-node-mismatch    Reinstall up-to-date global packages installed with a different Node.js version
  --ignore-node-mismatch       Skip up-to-date global packages installed with a different Node.js version
  -r, --recursive              Update recursively in all workspace packages
  --filter <PATTERN>           Filter packages in monorepo (can be used multiple times)
  -w, --workspace-root         Include workspace root
  -D, --dev                    Update devDependencies
  -P, --prod                   Update dependencies (production)
  -i, --interactive            Interactive mode
  --no-optional                Exclude optionalDependencies
  --no-save                    Don't update dependency ranges in package.json
  --workspace                  Only update if package exists in workspace (pnpm-specific)
  -h, --help                   Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp link -h`

show link help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp link [PACKAGE|DIR] [ARGS]...

Link packages for local development

Arguments:
  [PACKAGE|DIR]  Package name or directory to link
  [ARGS]...      Arguments to pass to package manager

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp unlink -h`

show unlink help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp unlink [OPTIONS] [PACKAGE|DIR] [ARGS]...

Unlink packages

Arguments:
  [PACKAGE|DIR]  Package name to unlink
  [ARGS]...      Arguments to pass to package manager

Options:
  -r, --recursive  Unlink in every workspace package
  -h, --help       Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp dedupe -h`

show dedupe help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp dedupe [OPTIONS] [-- <PASS_THROUGH_ARGS>...]

Deduplicate dependencies

Arguments:
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  --check           Check if deduplication would make changes
  --lockfile-only   Update the lockfile without installing dependencies
  --prefer-offline  Use cached packages when available
  --offline         Only use packages already in cache
  --ignore-scripts  Do not run lifecycle scripts
  --silent          Suppress Vite+ output and request native quiet output
  -h, --help        Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp outdated -h`

show outdated help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp outdated [OPTIONS] [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

Check for outdated packages

Arguments:
  [PACKAGES]...           Package name(s) to check
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  --long                       Show extended information
  --format <FORMAT>            Output format: table (default), list, or json
  -r, --recursive              Check recursively across all workspaces
  --filter <PATTERN>           Filter packages in monorepo
  -w, --workspace-root         Include workspace root
  -P, --prod                   Only production and optional dependencies
  -D, --dev                    Include dev dependencies
  --no-optional                Exclude optional dependencies
  --compatible                 Only show compatible versions
  --sort-by <FIELD>            Sort results by field
  -g, --global                 Check globally installed packages
  --concurrency <CONCURRENCY>  Number of global package checks to run in parallel (only with -g)
  -h, --help                   Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp why -h`

show why help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp why [OPTIONS] <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

Show why a package is installed

Arguments:
  <PACKAGES>...           Package(s) to check
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  --json                   Output in JSON format
  --long                   Show extended information
  --parseable              Show parseable output
  -r, --recursive          Check recursively across all workspaces
  --filter <PATTERN>       Filter packages in monorepo
  -w, --workspace-root     Check in workspace root
  -P, --prod               Only production dependencies
  -D, --dev                Only dev dependencies
  --depth <DEPTH>          Limit tree depth
  --no-optional            Exclude optional dependencies
  --exclude-peers          Exclude peer dependencies
  --find-by <FINDER_NAME>  Use a finder function defined in .pnpmfile.cjs
  -h, --help               Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp info -h`

show info help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp info [OPTIONS] <PACKAGE> [FIELD] [-- <PASS_THROUGH_ARGS>...]

View package information from the registry

Arguments:
  <PACKAGE>               Package name with optional version
  [FIELD]                 Specific field to view
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  --json      Output in JSON format
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm -h`

show pm help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm <COMMAND>

Forward a command to the package manager

Commands:
  ci                Clean install dependencies for CI environments
  approve-builds    Approve dependency lifecycle scripts (install/postinstall) to run
  prune             Remove unnecessary packages
  patch             Prepare a package for local patching
  patch-commit      Commit a prepared package patch
  pack              Create a tarball of the package
  list              List installed packages [alias: ls]
  licenses          Inspect licenses of installed dependencies
  view, info, show  View package information from the registry
  version           Forward the native package version command
  pkg               Manage package.json fields
  publish           Publish package to registry
  stage             Stage a package for publishing (npm staged publishing workflow)
  owner             Manage package owners [alias: author]
  team              Manage organization teams and memberships
  cache             Manage package cache
  config            Manage package manager configuration [alias: c]
  login             Log in to a registry [alias: adduser]
  logout            Log out from a registry
  whoami            Show the current logged-in user
  token             Manage authentication tokens
  audit             Run a security audit
  dist-tag          Manage distribution tags
  deprecate         Deprecate a package version
  search            Search for packages in the registry
  rebuild           Rebuild native modules [alias: rb]
  fund              Show funding information for installed packages
  ping              Ping the registry

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm ci -h`

show pm ci help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm ci [-- <PASS_THROUGH_ARGS>...]

Clean install dependencies for CI environments

Arguments:
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp env`

show env help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp env [COMMAND]

Manage Node.js and package-manager environments
For project environment variables, see vp dotenv.

Setup:
  setup  Create or update shims in VP_HOME/bin
  on     Enable managed mode for selected environment scopes
  off    Enable system-first mode for selected environment scopes
  print  Print PATH setup for the resolved environment

Manage:
  default         Set or show global environment defaults
  pin             Pin Node.js and package-manager versions in the project
  unpin           Remove project environment pins (alias for `pin --unpin`)
  use             Activate an environment for this shell session
  install, i      Install a resolved or explicit environment
  uninstall, uni  Uninstall explicit component versions
  clean           Remove unused runtimes and package managers
  exec, run       Execute a command in a resolved or explicit environment

Inspect:
  current                 Show current environment information
  doctor                  Run diagnostics and show environment status
  which                   Show path to the tool that would be executed
  list, ls                List locally installed environment components
  list-remote, ls-remote  List available versions from component registries

Examples:
  Setup:
    vp env setup                  # Create Node.js and package-manager shims
    vp env on                     # Manage Node.js and package managers
    vp env off pm                 # Prefer system package managers only
    vp env off pnpm               # Prefer system pnpm only
    vp env print                  # Print PATH setup for both components

  Manage:
    vp env default 22.19.0        # Set the Node.js default
    vp env default pnpm@12        # Set pnpm's default version
    vp env pin 22.19.0            # Pin Node.js for this project
    vp env use 22.19.0            # Use Node.js in this shell
    vp env clean                  # Clean all unused managed versions

  Inspect:
    vp env current                # Show current resolved environment
    vp env current --json         # JSON output for automation
    vp env doctor                 # Check environment configuration
    vp env which node             # Show which node binary will be used
    vp env list node              # List only Node.js installations
    vp env list-remote --lts      # List only Node.js LTS versions

  Execute:
    vp env exec --node lts node -v               # Override Node.js
    vp env exec --package-manager pnpm@12 pnpm i # Override the package manager
    vp env exec node -v                          # Resolve both components

Related Commands:
  vp install -g <package>       # Install a package globally
  vp uninstall -g <package>     # Uninstall a package globally
  vp update -g [package]        # Update global packages
  vp outdated -g [package]      # List outdated packages
  vp list -g [package]          # List global packages

Documentation: https://viteplus.dev/guide/env
```

## `vp upgrade -h`

show upgrade help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp upgrade [OPTIONS] [VERSION]

Update vp itself to the latest version

Arguments:
  [VERSION]  Target version (e.g., "0.2.0"). Defaults to latest

Options:
  --tag <TAG>            npm dist-tag to install [default: latest]
  --check                Check for updates without installing
  --rollback             Revert to the previously active version
  --force                Force reinstall even if already on the target version
  --silent               Suppress output
  --registry <REGISTRY>  Custom npm registry URL
  -h, --help             Print help

Documentation: https://viteplus.dev/guide/upgrade
```
