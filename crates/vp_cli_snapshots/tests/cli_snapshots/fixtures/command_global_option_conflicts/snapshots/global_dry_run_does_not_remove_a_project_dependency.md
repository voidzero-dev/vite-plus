# global_dry_run_does_not_remove_a_project_dependency

## `vpt write-file package.json '{"packageManager": "npm@11.16.0", "dependencies": {"testnpm2": "1.0.0"}}
'`


## `vp remove testnpm2 --dry-run -- --no-audit`

**Exit code:** 2

```
error: the following required arguments were not provided:
  <--global>

Usage: vp remove --dry-run <--global> <PACKAGES>... -- <PASS_THROUGH_ARGS>...

For more information, try '--help'.
```

## `vp remove testnpm2 --dry-run -D`

**Exit code:** 2

```
error: the following required arguments were not provided:
  <--global>

Usage: vp remove --dry-run --save-dev <--global> <PACKAGES>... [-- <PASS_THROUGH_ARGS>...]

For more information, try '--help'.
```

## `vpt print-file package.json`

the dependency stays

```
{"packageManager": "npm@11.16.0", "dependencies": {"testnpm2": "1.0.0"}}
```
