# migration_upgrade_setup_skipped_default_pnpm

## `vp migrate --no-interactive`

existing Vite+ project: upgrade the toolchain version only, skip the full setup

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  0.1.21 → <version>
    vite              → <version>
• Package manager settings configured
• Removed `vite` from pnpm peerDependencyRules: the core version now matches the bundled Vite
• Removed `vitest` from pnpm peerDependencyRules: the managed `vitest` is pinned to the real bundled Vitest version
• Skipped editor, hooks, and lint setup. Run `vp migrate --full` to apply them.
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file package.json`

vite-plus version upgrade is applied

```
{
  "name": "migration-upgrade-setup-skipped-default-pnpm",
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "devEngines": {
    "packageManager": {
      "name": "pnpm",
      "version": "<version>",
      "onFail": "download"
    }
  },
  "volta": {
    "node": "24.11.0"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

pnpm settings consolidated by the version upgrade

```
overrides:
  vite@*: 'catalog:'
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
```

## `vpt stat-file .node-version --assert-not file`

volta.node is not migrated without --full

```
.node-version: missing
```

## `vpt print-file tsconfig.json`

tsconfig baseUrl is left untouched without --full

```
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "baseUrl": "."
  }
}
```
