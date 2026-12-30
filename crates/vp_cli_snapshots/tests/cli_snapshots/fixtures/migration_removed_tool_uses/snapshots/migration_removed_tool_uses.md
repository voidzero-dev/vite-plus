# migration_removed_tool_uses

## `vp migrate --no-interactive`

scripts still run oxfmt and oxlint

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
! Warnings:
  - Migration removed oxlint, but these files still use it: scripts/check.sh. Use `vp lint` in them instead, or install oxlint again.
  - Migration removed oxfmt, but these files still use it: scripts/generate.mjs. Use `vp fmt` in them instead, or install oxfmt again.
```

## `vp migrate --no-interactive`

a project without the tools gets no warning

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
