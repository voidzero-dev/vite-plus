# env_pin_package_manager_uses_default_for_piped_reply

## `vpt pipe-stdin n -- vp env pin pnpm@10.19.0 --no-install`

```
✓ Pinned package manager to pnpm@10.19.0
  File: package.json
  Field: packageManager
note: Package manager will be downloaded on first use.
```

## `vpt print-file package.json`

```
{
  "name": "command-env-package-manager-mismatch",
  "private": true,
  "packageManager": "pnpm@10.19.0"
}
```
