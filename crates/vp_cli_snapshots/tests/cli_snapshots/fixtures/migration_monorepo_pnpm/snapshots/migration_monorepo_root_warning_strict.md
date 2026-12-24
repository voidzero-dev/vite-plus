# migration_monorepo_root_warning_strict

## `vpt json-edit .oxlintrc.json rules.camelcase '"error"'`


## `vp migrate --no-interactive --strict`

the summary lists the warning about the workspace root, and strict mode exits with code 1

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 6 config updates applied, 1 file had imports rewritten
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
! Warnings:
  - Stripped unsupported Oxlint rule(s) from the generated lint config: camelcase. These rule(s) are not available in Oxlint.
```
