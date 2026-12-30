# migration_repeat_with_suggested_env_pin

## `vpt write-file pnpm-lock.yaml 'lockfileVersion: '\''9.0'\''
'`


## `vp migrate --no-interactive`

the warning shows the command to run

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vp env pin pnpm@11.24.0 --no-install`

```
VITE+ - The Unified Toolchain for the Web

✓ Pinned package manager to pnpm@11.24.0
  File: package.json
  Field: devEngines.packageManager
note: Package manager will be downloaded on first use.
```

## `vp migrate --no-interactive`

the command from the warning declares pnpm, so the warning is gone

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
