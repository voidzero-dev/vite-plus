# migration_repeat_without_pnpm

## `vpt write-file pnpm-lock.yaml 'lockfileVersion: '\''9.0'\''
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt rm ../home/.vite-plus/config.json`

the global install's config is the local CLI's only sign of a global install


## `vp migrate --no-interactive`

an up-to-date project needs no pnpm

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
