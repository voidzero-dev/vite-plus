# migration_husky_catalog_version

## `git init`


## `vp migrate --no-interactive`

catalog dependencies should still be recognized as a Husky setup

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
▲ ⚠ Detected Husky — leaving its hooks, configuration, and dependencies unchanged. Migrate Husky manually before enabling Vite+ hooks.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
```

## `vpt print-file package.json`

Husky and lint-staged metadata should remain

```
{
  "name": "migration-husky-catalog-version",
  "scripts": {
    "prepare": "husky"
  },
  "devDependencies": {
    "husky": "catalog:",
    "lint-staged": "catalog:",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "lint-staged": {
    "*.js": "oxlint --fix"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

check pnpm-workspace.yaml has overrides and catalog

```
packages:
  - .

catalog:
  husky: ^9.1.7
  lint-staged: ^16.2.6
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
```

## `vpt print-file vite.config.ts`

no staged config should be introduced

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
});
```

## `vpt print-file .husky/pre-commit`

the Husky hook should remain unchanged

```
npx lint-staged
```
