# command_update_bun

## `vp update testnpm2 --workspace-root`

reject unsupported --workspace-root without updating dependencies

**Exit code:** 1

```
bun does not support --workspace-root.
```

## `vpt print-file package.json`

```
{
  "name": "command-update-bun",
  "version": "1.0.0",
  "dependencies": {
    "testnpm2": "*"
  },
  "devDependencies": {
    "test-vite-plus-package": "*"
  },
  "optionalDependencies": {
    "test-vite-plus-package-optional": "*"
  },
  "packageManager": "bun@1.3.11"
}
```

## `vp up testnpm2 --latest`

should update to absolute latest version

```
bun update <version> (<hash>)

 test-vite-plus-package@1.0.0
 test-vite-plus-package-optional@1.0.0

installed testnpm2@1.0.1

3 packages installed [<duration>]
```

## `vpt print-file package.json`

```
{
  "name": "command-update-bun",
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
  "packageManager": "bun@1.3.11"
}
```

## `vp update --prod`

Reject production dependency selection before Bun 1.4.

**Exit code:** 1

```
bun < 1.4 does not support --prod.
```

## `vp update --no-optional`

Reject optional dependency exclusion before Bun 1.4.

**Exit code:** 1

```
bun < 1.4 does not support --no-optional.
```

## `vp update --recursive`

Reject recursive updates before Bun 1.4.

**Exit code:** 1

```
bun < 1.4 does not support --recursive.
```

## `vp update --filter app`

Reject filtered updates before Bun 1.4.

**Exit code:** 1

```
bun < 1.4 does not support --filter.
```

## `vp update --interactive --recursive`

Interactive updates use the same Bun version requirement.

**Exit code:** 1

```
bun < 1.4 does not support --recursive.
```

## `vp update --interactive --filter app`

**Exit code:** 1

```
bun < 1.4 does not support --filter.
```
