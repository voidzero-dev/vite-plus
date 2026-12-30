# migration_monorepo_root_vitest_adjacent

## `vpt write-file node_modules/vitest/package.json '{"name":"vitest","version":"4.1.11"}'`

record the original runner version without adding a direct dependency


## `vp migrate --no-interactive`

root with a vitest-adjacent dep but no direct vitest still gets a direct vitest pin

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt print-file package.json`

vitest pinned at the root even though vite-plus is injected first

```
{
  "name": "migration-monorepo-root-vitest-adjacent",
  "scripts": {
    "test": "vp test",
    "prepare": "vp config"
  },
  "devDependencies": {
    "vitest-browser-svelte": "^2.1.0",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  }
}
```
