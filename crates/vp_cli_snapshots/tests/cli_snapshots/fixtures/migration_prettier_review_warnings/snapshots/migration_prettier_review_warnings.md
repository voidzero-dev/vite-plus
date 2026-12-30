# migration_prettier_review_warnings

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
• Prettier migrated to Oxfmt
! Warnings:
  - Oxfmt did not migrate some Prettier settings:
    - plugins: "prettier-plugin-organize-imports" is not supported, skipping...
    - Oxfmt also formats "**/*.toml" by default, add them to "ignorePatterns" to skip
  - Kept devDependencies in package.json that project files still use: prettier (scripts/format.mjs). Migration removed the Prettier config, so update any code that reads it.
```

## `vpt print-file package.json`

scripts/format.mjs imports prettier, so only the plugin is removed

```
{
  "name": "migration-prettier-review-warnings",
  "scripts": {
    "dev": "vp dev",
    "build": "vp build",
    "format": "vp fmt .",
    "format:check": "vp fmt --check .",
    "prepare": "vp config"
  },
  "devDependencies": {
    "prettier": "^3.0.0",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix"
  },
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  fmt: {
    semi: false,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
});
```

## `vp migrate --no-interactive`

a kept prettier without a config does not trigger the `vp migrate --full` hint

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```
