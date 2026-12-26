# command_update_pnpm11

## `vp update testnpm2`

should update package within semver range

```

dependencies:
 testnpm2 1.0.1

optionalDependencies:
 test-vite-plus-package-optional 1.0.0

devDependencies:
 test-vite-plus-package 1.0.0

Done in <duration> using pnpm <version>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-pnpm11",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "^1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "pnpm@11.0.6"
}
```

## `vp up testnpm2 --latest`

should to absolute latest version

```
Already up to date

Done in <duration> using pnpm <version>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-pnpm11",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "^1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "pnpm@11.0.6"
}
```

## `vp update -D`

should update only dev dependencies

```
Already up to date

dependencies: skipped

optionalDependencies: skipped

Done in <duration> using pnpm <version>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-pnpm11",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "^1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "pnpm@11.0.6"
}
```

## `vp update -P --no-save`

should update only dependencies and optionalDependencies without saving

```
Already up to date

devDependencies: skipped

Done in <duration> using pnpm <version>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-pnpm11",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "^1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-package": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "pnpm@11.0.6"
}
```

## `vp rm testnpm2`

should remove package from dependencies for the next test


## `vp add testnpm2@1.0.0 -O`

should skip optional dependencies

```

optionalDependencies:
 testnpm2 1.0.0 (1.0.1 is available)

Done in <duration> using pnpm <version>
```

## `vp update --no-optional --latest`

```
 -1
-

optionalDependencies:
- testnpm2
 testnpm2 1.0.1

Done in <duration> using pnpm <version>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-pnpm11",
  "version": "1.0.0",
  "devDependencies": {
    "test-vite-plus-package": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0",
    "testnpm2": "1.0.1"
  },
  "packageManager": "pnpm@11.0.6"
}
```

## `vp update`

should update all packages and change the package.json

```
Already up to date

Done in <duration> using pnpm <version>
```

## `vp update --recursive`

```

Done in <duration> using pnpm <version>
```

## `vpt print-file package.json`

```
{
  "name": "command-update-pnpm11",
  "version": "1.0.0",
  "devDependencies": {
    "test-vite-plus-package": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0",
    "testnpm2": "1.0.1"
  },
  "packageManager": "pnpm@11.0.6"
}
```
