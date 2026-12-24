# yarn_install_with_options

## `vp install --help`

print help message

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
```

## `vp run install`

```
$ vp install --prod ⊘ cache disabled
yarn install <version>
info No lockfile found.
[1/4] Resolving packages...
[2/4] Fetching packages...
[3/4] Linking dependencies...
[4/4] Building fresh packages...

success Saved lockfile.

Done in <duration>.
```

## `vpt list-dir node_modules`

```
tslib
```

## `vp run install`

install again hit cache

```
$ vp install --prod ⊘ cache disabled
yarn install <version>
[1/4] Resolving packages...
success Already up-to-date.

Done in <duration>.
```

## `vpt json-edit package.json packageManager yarn@2.4.2`


## `vp install --fix-lockfile`

Reject lockfile refresh before Yarn 4.

**Exit code:** 1

```
yarn < 4 does not support --fix-lockfile.
```
