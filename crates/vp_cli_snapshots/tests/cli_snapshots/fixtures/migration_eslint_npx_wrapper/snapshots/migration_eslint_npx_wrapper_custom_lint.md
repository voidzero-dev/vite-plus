# migration_eslint_npx_wrapper_custom_lint

The Vite config already has a lint block that is not from an earlier migration.

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite'\'';

export default defineConfig({
  lint: { rules: { '\''no-console'\'': '\''error'\'' } },
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

converts the rules for a manual merge and keeps ESLint for npx

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 file had imports rewritten
• ESLint rules migrated to Oxlint
! Warnings:
  - Kept eslint and its config for package.json scripts "lint", because vp lint does not automatically replace eslint in this command.
  - Kept eslint and its config for package.json scripts "lint:fix", because vp lint does not automatically replace eslint in this command.
  - Kept eslint and its config for package.json scripts "lint:cross-env-npx", because vp lint does not automatically replace eslint in this command.
  - Preserved .oxlintrc.json because vite.config.ts already has a lint config. Merge it manually.
```

## `vpt grep-file package.json '"lint:bare": "vp lint'`

the bare command is rewritten

```
package.json: found "\"lint:bare\": \"vp lint"
```

## `vpt print-file vite.config.ts`

a comment marks the conversion

```
// vp migrate: merged eslint.config.mjs.
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: { rules: { 'no-console': 'error' } },
});
// vp migrate: pending .oxlintrc.json.
```

## `vpt rm .oxlintrc.json`

the user merged the rules

```
```

## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`

a later run does not convert the rules again

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
◇ Updated . to Vite+ <version>
• Node <version>  pnpm
• Dependencies:
    vite   → <version>
! Warnings:
  - Kept eslint and its config for package.json scripts "lint", because vp lint does not automatically replace eslint in this command.
  - Kept eslint and its config for package.json scripts "lint:fix", because vp lint does not automatically replace eslint in this command.
  - Kept eslint and its config for package.json scripts "lint:cross-env-npx", because vp lint does not automatically replace eslint in this command.
```

## `vpt stat-file .oxlintrc.json --assert missing`

```
.oxlintrc.json: missing
```
