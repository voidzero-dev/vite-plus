# command_dedupe_pnpm10

## `vp dedupe --help`

should show help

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

## `vp dedupe --lockfile-only`

write the lockfile without installing dependencies

```
```

## `vpt stat-file pnpm-lock.yaml --assert file`

```
pnpm-lock.yaml: file
```

## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vp dedupe`

should dedupe dependencies

```
Already up to date

dependencies:
 testnpm2 1.0.1

optionalDependencies:
 test-vite-plus-package-optional 1.0.0

devDependencies:
 test-vite-plus-package 1.0.0
```

## `vp dedupe --offline --ignore-scripts --silent`

reuse the cached dependencies without running scripts or printing progress

```
```

## `vpt print-file package.json`

```
{
  "name": "command-dedupe-pnpm10",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "1.0.0"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vp dedupe --check`

should check if deduplication would make changes

```
```

## `vpt print-file package.json`

```
{
  "name": "command-dedupe-pnpm10",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "1.0.0"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vp dedupe -- --loglevel=warn`

support pass through arguments

```
```

## `vpt print-file package.json`

```
{
  "name": "command-dedupe-pnpm10",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "1.0.0"
  },
  "packageManager": "pnpm@10.18.0"
}
```

## `vpt json-edit package.json dependencies {}`

should check fails because no dependencies


## `vpt print-file package.json`

```
{
  "dependencies": {},
  "devDependencies": {
    "test-vite-plus-package": "1.0.0"
  },
  "name": "command-dedupe-pnpm10",
  "optionalDependencies": {
    "test-vite-plus-package-optional": "1.0.0"
  },
  "packageManager": "pnpm@10.18.0",
  "version": "1.0.0"
}
```

## `vp dedupe --check`

**Exit code:** 1

```
 ERR_PNPM_DEDUPE_CHECK_ISSUES  Dedupe --check found changes to the lockfile

Importers
.
└── - testnpm2 1.0.1

Packages
- testnpm2@1.0.1

Run pnpm dedupe to apply the changes above.
```

## `vp dedupe`

should dedupe fix the change by removing the dependencies

```
Packages: -1
-

dependencies:
- testnpm2
```

## `vpt print-file package.json`

```
{
  "dependencies": {},
  "devDependencies": {
    "test-vite-plus-package": "1.0.0"
  },
  "name": "command-dedupe-pnpm10",
  "optionalDependencies": {
    "test-vite-plus-package-optional": "1.0.0"
  },
  "packageManager": "pnpm@10.18.0",
  "version": "1.0.0"
}
```

## `vp dedupe --check`

```
```
