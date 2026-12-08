# migration_pending_builds

## `cd gated-build && vp pm pack --pack-destination ../artifacts`


## `cd tsdown && vp pm pack --pack-destination ../artifacts`


## `vpt rm -rf gated-build tsdown`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

pnpm 11 skips the postinstall scripts of gated-build and tsdown in the first install. Vite+ replaces tsdown, so the summary names only gated-build, once.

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

## `vpt print-file package.json`

Vite+ replaces tsdown, so the devDependency is gone

```
{
  "name": "migration-pending-builds",
  "private": true,
  "type": "module",
  "devDependencies": {
    "gated-build": "file:artifacts/gated-build-1.0.0.tgz",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `vp exec pnpm ignored-builds`

pnpm agrees: only gated-build waits for a decision

```
VITE+ - The Unified Toolchain for the Web

Automatically ignored builds during installation:
  gated-build@file:artifacts/gated-build-1.0.0.tgz
hint: To allow the execution of build scripts for a package, add its name to "allowBuilds" and set to "true", then run "pnpm rebuild".
hint: For example:
hint: allowBuilds:
hint:   esbuild: true
hint: If you don't want to build a package, set it to "false" instead.
```
