# migration_standalone_pnpm

## `vp migrate --no-interactive --no-hooks`

migration should work with pnpm, write overrides and peerDependencyRules to pnpm-workspace.yaml

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
! Warnings:
  - pnpm skipped build scripts for esbuild. Run `vp pm approve-builds` to approve or deny them.
```

## `vpt print-file package.json`

check package.json has no pnpm section

```
{
  "name": "migration-standalone-pnpm",
  "scripts": {
    "build": "pnpm exec vp build",
    "docs": "cd docs && pnpm vite build"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@10.33.2"
}
```

## `vpt print-file pnpm-workspace.yaml`

check pnpm-workspace.yaml has overrides, peerDependencyRules, and catalog

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: "catalog:"
```

## `vp run build`

the rewritten script builds the app

```
VITE+ - The Unified Toolchain for the Web

$ pnpm exec vp build ⊘ cache disabled
✓ 2 modules transformed.
computing gzip size...
dist/index.html  <size> kB │ gzip: <size> kB

✓ built in <duration>
```
