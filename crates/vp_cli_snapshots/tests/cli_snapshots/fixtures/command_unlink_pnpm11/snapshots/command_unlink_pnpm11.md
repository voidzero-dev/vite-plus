# command_unlink_pnpm11

## `vpt mkdir -p ../unlink-test-lib`

create test library

```
```

## `vpt write-file ../unlink-test-lib/package.json '{"name": "unlink-test-lib", "version": "1.0.0"}
'`

```
```

## `vp link ../unlink-test-lib`

link the library first

```

dependencies:
 unlink-test-lib 1.0.0 <- ../unlink-test-lib
```

## `vpt print-file package.json`

```
{
  "name": "command-unlink-pnpm11",
  "version": "1.0.0",
  "packageManager": "pnpm@11.0.6",
  "dependencies": {
    "unlink-test-lib": "link:../unlink-test-lib"
  }
}
```

## `vp unlink unlink-test-lib -- --no-frozen-lockfile`

should unlink the package (pnpm v11 requires --no-frozen-lockfile under CI=true)

```
Already up to date
```

## `vpt print-file package.json`

```
{
  "name": "command-unlink-pnpm11",
  "version": "1.0.0",
  "packageManager": "pnpm@11.0.6",
  "dependencies": {
    "unlink-test-lib": "link:../unlink-test-lib"
  }
}
```

## `vp link ../unlink-test-lib`

link again

```
```

## `vp unlink -- --no-frozen-lockfile`

should unlink all packages

```
Already up to date
```

## `vpt print-file package.json`

```
{
  "name": "command-unlink-pnpm11",
  "version": "1.0.0",
  "packageManager": "pnpm@11.0.6",
  "dependencies": {
    "unlink-test-lib": "link:../unlink-test-lib"
  }
}
```
