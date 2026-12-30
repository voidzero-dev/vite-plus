# managed_global_rejects_native_arguments

Vite+ manages global packages itself, so it cannot pass arguments after `--` to a package manager.

## `vp install -g typescript -- --ignore-scripts`

**Exit code:** 2

```
error: the argument '--global' cannot be used with '[PASS_THROUGH_ARGS]...'

Usage: vp install --global <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vp add -g typescript -- --ignore-scripts`

**Exit code:** 2

```
error: the argument '--global' cannot be used with '[PASS_THROUGH_ARGS]...'

Usage: vp add --global <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vp remove -g typescript -- --dry-run`

**Exit code:** 2

```
error: the argument '--global' cannot be used with '[PASS_THROUGH_ARGS]...'

Usage: vp remove --global <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vp update -g -- --dry-run`

**Exit code:** 2

```
error: the argument '--global' cannot be used with '[PASS_THROUGH_ARGS]...'

Usage: vp update --global [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vp outdated -g -- --json`

**Exit code:** 2

```
error: the argument '--global' cannot be used with '[PASS_THROUGH_ARGS]...'

Usage: vp outdated --global [PACKAGES]... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vp pm list -g -- --json`

**Exit code:** 2

```
error: the argument '--global' cannot be used with '[PASS_THROUGH_ARGS]...'

Usage: vp pm list --global [PATTERN] [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```
