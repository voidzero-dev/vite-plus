# migration_pending_builds_bun

## `cd gated-build && vp pm pack --pack-destination ../artifacts`


## `cd tsdown && vp pm pack --pack-destination ../artifacts`


## `vpt rm -rf gated-build tsdown`


## `vpt json-edit package.json packageManager bun@1.3.11`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

Bun prints only a count of blocked scripts, so migration asks Bun which packages are still untrusted. The migration removes tsdown first.

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  bun <version>
✓ Dependencies installed in <duration>
• 1 config update applied
! Warnings:
  - bun skipped build scripts for gated-build. Run `vp pm approve-builds gated-build` to approve them.
```
