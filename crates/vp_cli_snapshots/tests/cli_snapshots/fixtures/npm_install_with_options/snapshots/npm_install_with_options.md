# npm_install_with_options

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

https://docs.npmjs.com/cli/v10/commands/npm-install

```
$ vp install --prod --silent ⊘ cache disabled
```

## `vpt list-dir node_modules`

```
@oxlint
tslib
```

## `vp run install`

install again hit cache

```
$ vp install --prod --silent ⊘ cache disabled
```

## `vp run --last-details`

```

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    Vite+ Task Runner • Execution Summary
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Statistics:   1 task • 0 cache hits • 0 cache misses • 1 cache disabled
Performance:  no task has caching enabled

Task Details:
────────────────────────────────────────────────
  [1] npm-install-with-options#install: $ vp install --prod --silent ✓
      → Cache disabled in task configuration
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

## `vpt json-edit package.json packageManager npm@7.13.0`


## `vp install --filter app`

Reject workspace selection before npm 7.14.0.

**Exit code:** 1

```
npm < 7.14.0 does not support --filter.
```

## `vpt json-edit package.json packageManager npm@8.0.0`


## `vp install --workspace-root`

Reject workspace root inclusion before npm 8.1.0.

**Exit code:** 1

```
npm < 8.1.0 does not support --workspace-root.
```
