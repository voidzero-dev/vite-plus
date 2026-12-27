# migration_upgrade_hooks_flag_pnpm

## `git init`


## `vp migrate --hooks --no-interactive`

existing Vite+ project: upgrade plus only the git hooks action

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  0.1.21 → <version>
    vite              → <version>
• 2 config updates applied
• Git hooks configured
• Package manager settings configured
• Removed `vite` from pnpm peerDependencyRules: the core version now matches the bundled Vite
• Removed `vitest` from pnpm peerDependencyRules: the managed `vitest` is pinned to the real bundled Vitest version
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `git config --local core.hooksPath`

hooks configured to .vite-hooks/_

```
.vite-hooks/_
```

## `vpt print-file .vite-hooks/pre-commit`

pre-commit hook runs vp staged

```
vp staged
```

## `vpt stat-file .node-version --assert-not file`

volta.node is not migrated without --full

```
.node-version: missing
```
