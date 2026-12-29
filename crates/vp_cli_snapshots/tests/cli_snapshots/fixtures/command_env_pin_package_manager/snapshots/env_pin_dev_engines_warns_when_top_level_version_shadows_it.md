# env_pin_dev_engines_warns_when_top_level_version_shadows_it

## `vpt write-file package.json '{"name":"command-env-pin-package-manager","private":true,"packageManager":"pnpm@10.18.0"}
'`


## `vp env pin pnpm@11.0.0 --target dev-engines --no-install --force`

pinning a shadowed same-family devEngines version explains which declaration remains effective

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned package manager to pnpm@11.0.0
  File: package.json
  Field: devEngines.packageManager
warn: Top-level packageManager pnpm@10.18.0 remains effective; remove or update it to use devEngines.packageManager pnpm@11.0.0.
note: Package manager will be downloaded on first use.
```

## `vpt print-file package.json`

both explicitly targeted declarations remain unchanged except for the new devEngines pin

```
{
  "name": "command-env-pin-package-manager",
  "private": true,
  "packageManager": "pnpm@10.18.0",
  "devEngines": {
    "packageManager": {
      "name": "pnpm",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```

## `vp env pin pnpm@10.18.0+sha512.abc123 --target dev-engines --no-install --force`

the top-level field also shadows a hash for the same version

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned package manager to pnpm@10.18.0
  File: package.json
  Field: devEngines.packageManager
warn: Top-level packageManager pnpm@10.18.0 remains effective; remove or update it to use devEngines.packageManager pnpm@10.18.0 with the integrity hash.
note: Package manager will be downloaded on first use.
```
