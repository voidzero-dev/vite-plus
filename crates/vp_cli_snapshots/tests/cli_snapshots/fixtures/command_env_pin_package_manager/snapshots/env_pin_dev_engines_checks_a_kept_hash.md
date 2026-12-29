# env_pin_dev_engines_checks_a_kept_hash

## `vpt write-file package.json '{"devEngines": {"packageManager": {"name": "pnpm", "version": "10.18.0+sha512.abc123"}}}
'`


## `vp env pin pnpm@10.18.0`

a pin to the same version does not ask, and checks the download against the hash

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned package manager to pnpm@10.18.0
  File: package.json
  Field: devEngines.packageManager
warn: Failed to download pnpm <version>: Hash mismatch for pnpm@10.18.0: expected sha512.abc123, got sha512.e804f889f1cecc40d572db084eec3e4881739f8dec69c0ff10d2d1beff9a4e309383ba27b5b750059d7f4c149535b6cd0d2cb1ed3aeb739239a4284a68f40cfa
The `packageManager` hash covers the npm package tarball. Corepack hashes the same artifact.
```

## `vpt grep-file package.json 10.18.0+sha512.abc123`

the hash stays

```
package.json: found "10.18.0+sha512.abc123"
```
