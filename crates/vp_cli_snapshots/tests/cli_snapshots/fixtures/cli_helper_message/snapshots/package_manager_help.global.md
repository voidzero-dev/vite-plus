# package_manager_help

## `vp install --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp add --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp remove --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp update --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp link -h`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp link [PACKAGE|DIR] [ARGS]...

Link packages for local development

Arguments:
  [PACKAGE|DIR]  Package name or directory to link
  [ARGS]...      Arguments to pass to package manager

Options:
  -h, --help  Print help

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp unlink -h`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp dedupe --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp outdated --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp why --help`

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

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/
```

## `vp dlx --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp dlx [OPTIONS] <ARGS>...

Download and execute a package without installing it globally

Arguments:
  <ARGS>...  Package to execute and arguments

Options:
  -p, --package <NAME>  Package(s) to install before running
  -c, --shell-mode      Execute within a shell environment
  -s, --silent          Suppress all output except the executed command's output
  -h, --help            Print help

Environment:
  VP_PACKAGE_MANAGER  Override the project's package manager (e.g. pnpm@10)

Documentation: https://viteplus.dev/guide/package-management/dlx
```

## `vp pm approve-builds --help`

```
VITE+ - The Unified Toolchain for the Web

Usage: vp pm approve-builds [OPTIONS] [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

Approve dependency lifecycle scripts (install/postinstall) to run

Arguments:
  [PACKAGES]...           Packages to approve, or to deny with a `!` prefix (pnpm >= 11.0.0, npm >= 11.16.0). Omit to launch interactive mode (pnpm) or list pending packages (npm >= 11.16.0)
  [PASS_THROUGH_ARGS]...  Additional arguments to pass through to the package manager

Options:
  --all       Approve every package currently pending approval (pnpm >= 10.32.0, npm >= 11.16.0). Mutually exclusive with positional packages
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/package-management/
```
