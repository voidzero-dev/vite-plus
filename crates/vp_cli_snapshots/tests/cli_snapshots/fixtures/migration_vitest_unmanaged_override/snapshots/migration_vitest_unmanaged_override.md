# migration_vitest_unmanaged_override

## `vp migrate --no-interactive`

vitest omitted from managed overrides must remain user-owned

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt print-file package.json`

The project keeps its Vitest and @vitest/ui versions without gaining a direct Vite dependency.

```
{
  "name": "migration-vitest-unmanaged-override",
  "scripts": {
    "test": "vp test",
    "prepare": "vp config"
  },
  "devDependencies": {
    "@vitest/ui": "<version>",
    "vitest": "<version>",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

no vitest catalog or override should be introduced

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@latest
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
peerDependencyRules:
  allowAny:
    - vite
  allowedVersions:
    vite: '*'
```

## `vp migrate --no-interactive`

Run the existing-project upgrade with the same unmanaged Vitest.

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite               → <version>
    vitest      4.0.13 → <version>
    @vitest/ui  4.0.13 → <version>
```

## `vpt print-file package.json`

```
{
  "name": "migration-vitest-unmanaged-override",
  "scripts": {
    "test": "vp test",
    "prepare": "vp config"
  },
  "devDependencies": {
    "@vitest/ui": "<version>",
    "vitest": "<version>",
    "vite-plus": "catalog:"
  }
}
```
