# command_remove_bun

## `vp remove`

should error because no packages specified

**Exit code:** 2

```
error: the following required arguments were not provided:
  <PACKAGES>...

Usage: vp remove <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vp remove testnpm2 -D`

reject unsupported --save-dev even when the package is absent

**Exit code:** 1

```
bun does not support --save-dev.
```

## `vpt print-file package.json`

```
{
  "name": "command-remove-bun",
  "version": "1.0.0",
  "packageManager": "bun@1.3.11"
}
```

## `vp add testnpm2`

should add packages to dependencies

```
bun add <version> (<hash>)

installed testnpm2@1.0.1

1 package installed [<duration>]
```

## `vp add -D test-vite-plus-install`

```
bun add <version> (<hash>)

installed test-vite-plus-install@1.0.0

1 package installed [<duration>]
```

## `vp add -O test-vite-plus-package-optional`

```
bun add <version> (<hash>)

installed test-vite-plus-package-optional@1.0.0

1 package installed [<duration>]
```

## `vpt print-file package.json`

```
{
  "name": "command-remove-bun",
  "version": "1.0.0",
  "packageManager": "bun@1.3.11",
  "dependencies": {
    "testnpm2": "^1.0.1"
  },
  "devDependencies": {
    "test-vite-plus-install": "^1.0.0"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0"
  }
}
```

## `vp remove testnpm2 test-vite-plus-install`

should remove packages from dependencies

```
bun remove <version> (<hash>)

- testnpm2
- test-vite-plus-install
2 packages removed [<duration>]
```

## `vpt print-file package.json`

```
{
  "name": "command-remove-bun",
  "version": "1.0.0",
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0"
  },
  "packageManager": "bun@1.3.11"
}
```

## `vp remove -O test-vite-plus-package-optional`

reject --save-optional without removing the dependency

**Exit code:** 1

```
bun does not support --save-optional.
```

## `vpt print-file package.json`

```
{
  "name": "command-remove-bun",
  "version": "1.0.0",
  "optionalDependencies": {
    "test-vite-plus-package-optional": "^1.0.0"
  },
  "packageManager": "bun@1.3.11"
}
```
