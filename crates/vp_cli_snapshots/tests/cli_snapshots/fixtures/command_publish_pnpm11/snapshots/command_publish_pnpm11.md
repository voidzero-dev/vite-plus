# command_publish_pnpm11

## `vp pm publish --dry-run -- --loglevel error`

should preview publish without actually publishing (uses pnpm publish --dry-run)

```
```

## `vp pm publish --dry-run --json`

Reject pnpm 11.0.6, which silently omitted JSON output.

**Exit code:** 1

```
pnpm >= 11.0.0 && < 11.0.7 does not support --json.
```
