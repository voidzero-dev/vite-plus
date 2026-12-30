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

Environment:
  Package manager  Not found
  Node.js          <version>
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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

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

## `vp pm cache --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm cache <SUBCOMMAND> [-- <PASS_THROUGH_ARGS>...]

Manage package cache

Arguments:
  <SUBCOMMAND>            Subcommand: dir, path, clean
  [PASS_THROUGH_ARGS]...  Additional arguments

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm config --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm config <COMMAND>

Manage package manager configuration

Commands:
  list    List all configuration
  get     Get configuration value
  set     Set configuration value
  delete  Delete configuration key

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm list --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm list [OPTIONS] [PATTERN] [-- <PASS_THROUGH_ARGS>...]

List installed packages

Arguments:
  [PATTERN]               Package pattern to filter
  [PASS_THROUGH_ARGS]...  Additional arguments

Options:
  --depth <DEPTH>          Maximum depth of dependency tree
  --json                   Output in JSON format
  --long                   Show extended information
  --parseable              Parseable output format
  -P, --prod               Only production dependencies
  -D, --dev                Include dev dependencies
  --no-optional            Exclude optional dependencies
  --exclude-peers          Exclude peer dependencies
  --only-projects          Show only project packages
  --find-by <FINDER_NAME>  Use a finder function
  -r, --recursive          List across all workspaces
  --filter <PATTERN>       Filter packages in monorepo
  -g, --global             List global packages
  -h, --help               Print help

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm owner --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm owner <COMMAND>

Manage package owners

Commands:
  list  List package owners [alias: ls]
  add   Add package owner
  rm    Remove package owner

Options:
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm pack --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm pack [OPTIONS] [-- <PASS_THROUGH_ARGS>...]

Create a tarball of the package

Arguments:
  [PASS_THROUGH_ARGS]...  Additional arguments

Options:
  -r, --recursive                        Pack all workspace packages
  --filter <PATTERN>                     Filter packages to pack
  --out <OUT>                            Output path for the tarball
  --pack-destination <PACK_DESTINATION>  Directory where the tarball will be saved
  --pack-gzip-level <PACK_GZIP_LEVEL>    Gzip compression level (0-9)
  --json                                 Output in JSON format
  -h, --help                             Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm prune --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm prune [OPTIONS] [-- <PASS_THROUGH_ARGS>...]

Remove unnecessary packages

Arguments:
  [PASS_THROUGH_ARGS]...  Additional arguments

Options:
  --prod         Remove devDependencies
  --no-optional  Remove optional dependencies
  -h, --help     Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm publish --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm publish [OPTIONS] [TARBALL|FOLDER] [-- <PASS_THROUGH_ARGS>...]

Publish package to registry

Arguments:
  [TARBALL|FOLDER]        Tarball or folder to publish
  [PASS_THROUGH_ARGS]...  Additional arguments

Options:
  --dry-run                  Preview without publishing
  --tag <TAG>                Publish tag
  --access <ACCESS>          Access level (public/restricted)
  --otp <OTP>                One-time password for authentication
  --no-git-checks            Skip git checks
  --publish-branch <BRANCH>  Set the branch name to publish from
  --report-summary           Save publish summary
  --provenance               Publish with provenance
  --force                    Force publish
  --json                     Output in JSON format
  -r, --recursive            Publish all workspace packages
  --filter <PATTERN>         Filter packages in monorepo
  -h, --help                 Print help

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp pm view --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm view [OPTIONS] <PACKAGE> [FIELD] [-- <PASS_THROUGH_ARGS>...]

View package information from the registry

Arguments:
  <PACKAGE>               Package name with optional version
  [FIELD]                 Specific field to view
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  --json      Output in JSON format
  -h, --help  Print help

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vpx --help`

```
Execute a command from a local or remote npm package, or run a script file

Usage: vpx [OPTIONS] <pkg[@version]> [args...]
       vpx [OPTIONS] [NODE_OPTIONS] <script> [args...]

Arguments:
  <pkg[@version]>  Package binary to execute
  <script>         Script file to run (.ts, .mts, .cts, .tsx, .js, .mjs, .cjs, .jsx)
  [args...]        Arguments to pass to the command or script

Options:
  -p, --package <NAME>  Package(s) to install if not found locally
  -c, --shell-mode      Execute the command within a shell environment
  -s, --silent          Suppress all output except the command's output
  -y, --yes             Download a package that is not installed without asking
      --tsconfig <PATH> tsconfig.json to use when running a script
  -v, --version         Print the Vite+ version
  -h, --help            Print help

Before a script, --watch reruns it when a file it uses changes (see `vpx --watch --help`).

In a terminal, vpx asks before it downloads a package that is not installed.

Examples:
  vpx eslint .                           # Run local eslint (or download)
  vpx create-vue my-app                  # Download and run create-vue
  vpx oxlint@1.85.0 --version            # Run specific version
  vpx -p cowsay -c 'echo "hi" | cowsay'  # Shell mode with package
  vpx ./scripts/seed.ts --dry-run        # Run a TypeScript script
  vpx --inspect ./server.ts              # Pass Node.js options before the script
  vpx --watch ./server.ts                # Rerun the script when a file it uses changes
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

Environment:
  VP_NODE_VERSION     Override the Node.js version (e.g. 22)
  VP_PACKAGE_MANAGER  Select the package manager for vp commands (e.g. pnpm@10)
  VP_ENV_FORBIDDEN=1  Disable Vite+ management of Node.js and package managers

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

## `vp env print --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp env print [SCOPE]

Print shell snippet to set environment for current session

Arguments:
  [SCOPE]  Limit output to node, pm, npm, pnpm, yarn, or bun

Options:
  -h, --help  Print help

Environment:
  VP_SHELL  Choose the shell syntax for the PATH snippet (e.g. fish)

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
