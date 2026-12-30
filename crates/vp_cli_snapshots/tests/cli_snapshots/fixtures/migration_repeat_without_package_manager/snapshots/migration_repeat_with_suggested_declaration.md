# migration_repeat_with_suggested_declaration

## `vpt write-file pnpm-lock.yaml 'lockfileVersion: '\''9.0'\''
'`


## `vp migrate --no-interactive`

the warning shows the field to add

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Add `"packageManager": "pnpm@<version>"` to package.json to declare it.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt json-edit package.json packageManager pnpm@11.24.0`


## `vp migrate --no-interactive`

the field from the warning declares pnpm, so the warning is gone

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
