# migration_pending_builds

## `cd gated-build && vp pm pack --pack-destination ../artifacts`


## `vpt rm -rf gated-build`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

pnpm 11 skips the dependency's postinstall script in both migration installs. The summary names the package once.

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
! Warnings:
  - pnpm skipped build scripts for gated-build. Run `vp pm approve-builds` to approve or deny them.
```
