<script setup lang="ts">
import { migrationPrompt, upgradePrompt } from '../.vitepress/theme/data/migration-prompts.ts';
</script>

# Migrate to Vite+

`vp migrate` helps move existing projects onto Vite+.

## Overview

This command is the starting point for consolidating separate Vite, Vitest, Oxlint, Oxfmt, ESLint, Prettier, tsdown, tsup, tsx, oxnode, and ts-node setups into Vite+.

Use it when you want to take an existing project and move it onto the Vite+ defaults instead of wiring each tool by hand.

## Manual Migration Checklist

Run `vp migrate` before you add `vite-plus` to `package.json`. On a project that already depends on `vite-plus`, `vp migrate` only [upgrades](./migrate-rules.md#upgrade-vs-full-setup) and does not move ESLint, Prettier, Oxlint, or Oxfmt configuration into `vite.config.ts`.

If you migrate without `vp migrate`, cover each item. [Migration Rules](./migrate-rules.md) describes each step in full.

1. **Dependencies:** Add `vite-plus` to `devDependencies`, keep `typescript`, and remove standalone tools (`eslint`, `@eslint/js`, `typescript-eslint`, `eslint-config-prettier`, `prettier`, `oxlint`, `oxfmt`, `tsdown`, and `vitest` unless the package [directly requires it](./migrate-rules.md#when-vitest-is-directly-required)).
2. **Imports:** In `vite.config.ts`, import `defineConfig` from `vite-plus`. Rewrite `vitest` imports to `vite-plus/test`, `vitest/*` to `vite-plus/test*`, and `tsdown` to `vite-plus/pack`. Keep `declare module 'vitest'` augmentations unchanged.
3. **Configuration:** Move `eslint.config.*`, `.prettierrc*`, `.oxlintrc.json`, `.oxfmtrc.json`, and `tsdown.config.*` into `lint`, `fmt`, and `pack` in `vite.config.ts` (see [ESLint](#eslint), [Prettier](#prettier), and [tsdown](#tsdown)), then delete the standalone config files. Vite+ does not read `.oxlintrc.json` or `.oxfmtrc.json`.
   - **From ESLint:** Oxlint's default `correctness` category reports **warnings** (exit 0). Setting `categories: { correctness: 'error' }` (with `plugins: ['typescript', ...]`) raises that category to errors, but some ESLint/TS-ESLint recommended rules live outside `correctness` — including `pedantic`/`restriction` rules (`no-fallthrough`, `no-prototype-builtins`, `typescript/no-empty-object-type`) and `nursery` JS rules such as `no-undef` (off by default in Oxlint). To match your ESLint rule set, run `vp migrate` (or `vp migrate --full` on an existing Vite+ project) and review skipped-rule warnings; when migrating manually, inspect effective ESLint rules for **both `.js` and `.ts` files** (for example with `eslint --print-config`) and configure supported equivalents explicitly, preserving each rule's effective severity and file scope before retiring ESLint. For example, with unmodified `js.configs.recommended` and `tseslint.configs.recommended` presets (where `tseslint.configs.recommended` disables `no-undef` and other TS-checked JS rules only on `**/*.{ts,tsx,mts,cts}` files), keep `'no-undef': 'error'` at top level for JS files and disable TS-redundant JS rules only inside a `['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts']` override. Enable `options: { typeAware: true }` for type-aware rules such as `typescript/no-floating-promises` (add `typeCheck: true` to also run TypeScript type-checking during `vp lint`). Do **not** disable core `no-unused-vars`, `no-array-constructor`, or `no-unused-expressions` in TypeScript overrides — Oxlint aliases the `typescript/*` names to the core rules, so turning off the core rule disables both.
   - **From Prettier:** Copy Prettier options into `fmt`, or run standalone `vp fmt --migrate=prettier` to convert the config into `fmt` (it skips conversion if a `fmt` block already exists; verify your settings were merged into `fmt`, merging manually if skipped, before deleting old Prettier config files, removing dependencies, and rewriting scripts). Oxfmt defaults to `printWidth: 100` (Prettier: `80`) and `sortPackageJson: true` (Prettier: `false`), so set them explicitly when matching Prettier defaults. Copy `.prettierignore` entries into `fmt.ignorePatterns` (Oxfmt loads `.prettierignore` from the current working directory unless `--ignore-path` is passed, so `fmt.ignorePatterns` in root `vite.config.ts` is recommended when running `vp fmt` from subdirectories).
4. **Import check:** Enable the Vite+ lint rule so that `vp lint` reports any `vitest` import that remains:

   ```ts
   lint: {
     jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
     rules: { 'vite-plus/prefer-vite-plus-imports': 'error' },
   },
   ```

5. **Scripts:** Change `vite` to `vp dev`, `vite build` to `vp build`, `vite preview` to `vp preview`, `vitest` to `vp test`, `eslint` to `vp lint` (drop ESLint-only flags such as `--cache`), `oxlint` to `vp lint`, `prettier --write` to `vp fmt`, `prettier --check` to `vp fmt --check`, `oxfmt` to `vp fmt`, and `tsdown` to `vp pack`. Keep compatible arguments.
6. **Validation:** Run `vp install`, `vp check`, and `vp test`, then `vp build` for applications or `vp pack` for libraries.

## Usage

```bash
vp migrate
vp migrate <path>
vp migrate --no-interactive
```

## Target Path

The positional `PATH` argument is optional.

- If omitted, `vp migrate` migrates the current directory
- If provided, it migrates that target directory instead
- For a monorepo, the target must be the workspace root. Vite+ cannot migrate one workspace member, because migration updates the package-manager configuration, the catalogs, and the lockfiles that all members share.

```bash
vp migrate
vp migrate my-app
```

## Options

- `--agent <name>` writes agent instructions into the project
- `--no-agent` skips agent instruction setup
- `--editor <name>` writes editor config files into the project
- `--no-editor` skips editor config setup
- `--hooks` sets up pre-commit hooks
- `--no-hooks` skips hook setup
- `--no-interactive` runs the migration without prompts
- `--full` - Also run full setup (ESLint, Prettier, hooks, agent) when `vite-plus` is already in `package.json`; without `--full`, existing Vite+ projects run upgrade-only

## Migration Flow

The `migrate` command is designed to move existing projects onto Vite+ quickly. Here is what the command does:

- Updates project dependencies
- Rewrites imports where needed
- Merges tool-specific config into `vite.config.ts`
- Updates scripts to the Vite+ command surface
- Can set up commit hooks
- Can write agent and editor configuration files
- Formats the migrated project

See [Migration Rules](./migrate-rules.md) for the exact dependency, source rewrite, and package-manager behavior.

Most projects will require further manual adjustments after running `vp migrate`.

For the Vitest v5 upgrade, read the [compatibility settings and review checklist](./vitest-v5.md) and the [upstream Vitest migration guide](https://vitest.dev/guide/migration/). The preflight checks your original runner version and Node runtime before dependency updates. Keep the original lockfile available and resolve blocking findings before retrying.

### Keeping upstream imports in templates and examples

If your root `vite.config.ts` enables `vite-plus/prefer-vite-plus-imports`, add
this entry to `lint.overrides` to keep `vite` and `vitest` imports in templates
and examples.

```json
{
  "files": ["templates/**", "examples/**"],
  "rules": { "vite-plus/prefer-vite-plus-imports": "off" }
}
```

`vp migrate`, `vp lint --fix`, and `vp check --fix` all use this override for
Vite and Vitest import rewrites. Oxlint matches the file patterns relative to
the root config directory. A later matching override can re-enable the rule.

Migration keeps the dependencies that supply preserved `vitest`,
`@vitest/browser`, and `@vitest/browser-preview` imports. If a template outside
the workspace imports `vitest` from the root project, the root keeps its dependency.
When migration removes a `tsdown` development dependency, it still rewrites
imports from `tsdown` to `vite-plus/pack`.

## Recommended Workflow

Before running the migration:

- For projects that do not use Vite+ yet, upgrade to Vite 7+ and Vitest 4+ first
- Make sure you understand any existing lint, format, or test setup that should be preserved

After running the migration:

- Run `vp install`
- Run `vp check`
- Run `vp test`
- Run `vp build` (or `vp pack` if you are building a library)

## Migration Prompt

View and copy this prompt into your coding agent to migrate an existing project to Vite+:

<CopyPrompt :prompt="migrationPrompt" label="View Migration Prompt" />

## Upgrade from Vite+ 0.3 to 1.0

Vite+ 1.0 includes the breaking changes in Vitest 5. Read the [Vite+ compatibility guide](./vitest-v5.md) alongside the [upstream migration guide](https://vitest.dev/guide/migration/).

Library builds also use tsdown 0.23. Review the [pack configuration migration rules](./migrate-rules.md#pack-configuration) and [upstream release notes](https://github.com/rolldown/tsdown/releases/tag/v0.23.0) for option changes and new defaults.

Keep your project's original dependencies and lockfile until migration identifies the old runner. Updating the project dependencies first can prevent the migration from preserving v4 behavior. Use one of the following paths from the workspace root.

### With the Global CLI

Upgrade the [global CLI](./upgrade.md#global-vp) to your target 1.0 release, then run `vp migrate --no-interactive`. For a preview, follow the [preview installation instructions](./upgrade.md#global-vp-preview).

### Without the Global CLI

Use an existing Node.js runtime that satisfies `^22.18.0 || ^24.11.0 || >=26.0.0`. Run the target migrator through your package manager without adding it to the project first. For the `1.11.0` release:

::: code-group

```bash [pnpm]
pnpm dlx --package=vite-plus@1.11.0 vp migrate --no-interactive
```

```bash [npm]
npx --package=vite-plus@1.11.0 vp migrate --no-interactive
```

:::

Replace `1.11.0` with your target release. For a preview, use the version from the PR and pass `--registry=https://registry-bridge.viteplus.dev` to `pnpm` or `npx` before the `vp` command. Keep the version in `--package` explicit so you run the target migrator rather than the old local CLI.

After migration, finish dependency installation and validate with the updated local CLI:

::: code-group

```bash [pnpm]
pnpm install
pnpm exec vp check
pnpm exec vp test
pnpm exec vp build
```

```bash [npm]
npm install
npm exec -- vp check
npm exec -- vp test
npm exec -- vp build
```

:::

Use `vp pack` in place of `vp build` for a library that uses the pack command. Run configured browser, coverage, and benchmark suites as well.

### Review the Upgrade

On an existing Vite+ project, use the default upgrade flow. Add `--full` if you also want to repeat project setup. Resolve blockers and review the file-specific report before committing. See [Upgrade vs. Full Setup](./migrate-rules.md#upgrade-vs-full-setup) for the scope of each mode.

After the migrated project passes validation, [check whether you can remove the generated v4 compatibility settings](./vitest-v5.md#remove-unneeded-compatibility-settings) with no code changes or small, localized fixes. Keep compatibility for now if removal requires extensive test changes or you cannot validate the result.

For libraries, review the generated [tsdown compatibility settings](#tsdown) after a successful `vp pack` run. Follow their documentation links before adopting the new defaults, and check the emitted imports and declarations with your package's consumers.

### Copy Prompt

View and copy this prompt into your coding agent to upgrade an existing Vite+ 0.3 project:

<CopyPrompt :prompt="upgradePrompt" label="View Upgrade Prompt" />

## Tool-Specific Migrations

### Vitest

Vitest is automatically migrated through `vp migrate`. `vite-plus` re-exports upstream `vitest@5.1.2` under `vite-plus/test*`, so for node-mode tests a single `vite-plus` install is enough — you no longer need to install `vitest` directly.

For browser mode, you can use the base browser runtime (`@vitest/browser`) and Preview provider (`@vitest/browser-preview`) included in `vite-plus`. To use Playwright or WebDriverIO, you also need the opt-in provider (`@vitest/browser-playwright` or `@vitest/browser-webdriverio`) and its framework peer (`playwright` or `webdriverio`).

`vp migrate` adds the Playwright provider at the bundled Vitest version and ensures its framework peer. You can import it from `vite-plus/test/browser-playwright`.

For WebDriverIO, import from the community-maintained `@vitest/browser-webdriverio`. Migration restores legacy Vite+ provider imports, ensures a provider version of at least `5.0.0`, and adds an `@vitest/browser` override that matches the bundled runner. Manage later provider upgrades and framework peers yourself. See [Community WebDriverIO provider](./vitest-v5.md#community-webdriverio-provider).

If you are migrating manually, update all the imports to `vite-plus/test*` instead:

```ts
// before
import { playwright } from '@vitest/browser-playwright';
import { describe, expect, it, vi } from 'vitest';
import { defineConfig } from 'vitest/config';

const { page } = await import('@vitest/browser/context');

// after
import { defineConfig } from 'vite-plus';
import { describe, expect, it, vi } from 'vite-plus/test';
import { playwright } from 'vite-plus/test/browser-playwright';

const { page } = await import('vite-plus/test/browser/context');
```

`declare module 'vitest'` / `declare module '@vitest/browser*'` augmentations are intentionally **not** rewritten — `vite-plus/test*` is a thin re-export of upstream `vitest*`, so type augmentations have to target the upstream module identity to merge correctly. Leave those `declare module` statements pointing at `'vitest'` / `'@vitest/browser*'`.

### ESLint

`vp migrate` (or `vp migrate --full` on an existing Vite+ project) converts the root ESLint flat config (`eslint.config.*`) into the `lint` block in `vite.config.ts` using `@oxlint/migrate` (with `--with-nursery` so nursery rules such as `no-undef` are preserved, plus `--type-aware` when root `tsconfig*.json` files do not use `baseUrl`), removes replaced ESLint dependencies and config files across the workspace, and rewrites `eslint` scripts to `vp lint`. In monorepos with package-level ESLint configs not imported by the root config, save those package-specific rules before migrating and add them to root `lint.overrides` afterward (adding a custom `lint` block before running `vp migrate` causes it to leave the converted root config in `.oxlintrc.json` for manual merging).

When migrating an ESLint flat config manually:

- **Plugins and presets:** Declare built-in Oxlint plugins in `lint.plugins` (such as `['typescript']`). Oxlint's default `correctness` category reports warnings (exit `0`). Setting `categories: { correctness: 'error' }` raises that category to errors, while some ESLint and TypeScript-ESLint recommended rules live outside `correctness` — including `pedantic`/`restriction` rules (for example `no-fallthrough`, `no-prototype-builtins`, and `typescript/no-empty-object-type`) and `nursery` JS rules such as `no-undef` (off by default in Oxlint). To match your ESLint rule set, run `vp migrate` (or `vp migrate --full` on an existing Vite+ project) and review skipped-rule warnings; when migrating manually, inspect effective ESLint rules for **both `.js` and `.ts` files** (for example with `eslint --print-config`) and configure supported equivalents explicitly, preserving each rule's effective severity and file scope before retiring ESLint.
- **JS vs. TypeScript overrides:** `tseslint.configs.recommended` disables `no-undef` and other TypeScript-checked JS rules only on `**/*.{ts,tsx,mts,cts}` files. When migrating manually from unmodified `js.configs.recommended` and `tseslint.configs.recommended` presets, keep `'no-undef': 'error'` at top level for JS files and disable TypeScript-redundant JS rules only inside a `['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts']` override in `lint.overrides` (matching your project's effective severity and scope if you customized those rules).
- **Type-aware linting:** Set `options: { typeAware: true }` for type-aware rules such as `typescript/no-floating-promises`. Add `typeCheck: true` to also run TypeScript type-checking during `vp lint`.
- **Ignores:** Move only global `ignores` objects from ESLint flat config (objects containing only `ignores`, and optionally `name`) into top-level `lint.ignorePatterns`. Keep scoped `ignores` (objects with other keys such as `files`, `rules`, `languageOptions`, `plugins`, or `settings`) scoped using `lint.overrides[].excludeFiles` so they do not disable linting for those files across all other rules. `lint.ignorePatterns` uses gitignore-style matching, so bare root-only ESLint patterns like `'config.js'` match in all subdirectories unless anchored with a leading slash (`'/config.js'`).
- **TypeScript rule aliasing:** Oxlint aliases `typescript/no-unused-vars`, `typescript/no-array-constructor`, and `typescript/no-unused-expressions` to the corresponding core rules. Do not disable the core rule in a TypeScript override, or both rules will be turned off.
- **Dependencies and scripts:** Remove ESLint packages (`eslint`, `@eslint/js`, `typescript-eslint`, `eslint-config-prettier`, and replaced ESLint plugins) from `devDependencies`, keep `typescript`, delete `eslint.config.*`, and rewrite `eslint` scripts to `vp lint` while dropping ESLint-only flags such as `--cache`.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    plugins: ['typescript'],
    categories: {
      correctness: 'error',
    },
    ignorePatterns: ['dist/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
```

See the [Lint guide](/guide/lint) for configuration details and JS plugin support.

### Prettier

`vp migrate` (or `vp migrate --full` on an existing Vite+ project) handles the full Prettier migration: it runs `vp fmt --migrate=prettier`, deletes old Prettier config files (`.prettierrc*`, `prettier.config.*`), removes `prettier` and `prettier-plugin-*` from `devDependencies`, and rewrites `prettier` scripts in `package.json` to `vp fmt`. It preserves Prettier when the config format is unsupported or a custom `fmt` block already exists.

Standalone `vp fmt --migrate=prettier` only converts the Prettier config and merges it into the `fmt` block in `vite.config.ts` (and skips conversion if a `fmt` block already exists). Verify that your settings were merged into `fmt` (merging them manually if skipped) before deleting the old Prettier config files, removing `prettier` dependencies, and rewriting `package.json` scripts.

When migrating manually:

- **Options and defaults:** Move Prettier options into `fmt` in `vite.config.ts` and delete the standalone config file. Oxfmt defaults to `printWidth: 100` (Prettier: `80`) and `sortPackageJson: true` (Prettier: `false`), so set them explicitly if you want to preserve Prettier's defaults.
- **Ignore patterns:** Oxfmt loads `.prettierignore` from the current working directory by default (unless `--ignore-path` is passed), so copying its entries into `fmt.ignorePatterns` in root `vite.config.ts` and removing `.prettierignore` is recommended when running `vp fmt` from subdirectories.
- **Dependencies and scripts:** Remove `prettier` and `prettier-plugin-*` from `devDependencies`, and rewrite `prettier --write` to `vp fmt` and `prettier --check` to `vp fmt --check`.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    printWidth: 80,
    singleQuote: true,
    sortPackageJson: false,
    ignorePatterns: ['dist/**'],
  },
});
```

See the [Format guide](/guide/fmt) for configuration details.

### tsdown

`vp migrate` updates supported static options in `pack` blocks and `tsdown.config.*` for tsdown 0.23. This also runs for existing Vite+ projects and workspace packages without `--full`. See [Pack Configuration](./migrate-rules.md#pack-configuration) for the option mappings and cases that require manual review.

When the project's installed tsdown version is older than 0.23 or cannot be determined, the transform preserves earlier defaults by inserting `deps.resolveDepSubpath: true` and, when ATTW checks are enabled, `attw.profile: 'strict'` if these settings are absent. For Vite+ pack configs, it reads the installed `vite-plus/dist/toolchain.json`. This includes `tsdown.config.*` files that already import `vite-plus/pack` before migration rewrites imports. Standalone tsdown configs use their installed tsdown version. Older Vite+ installations without this manifest retain the legacy defaults. Projects already using tsdown 0.23 or later do not receive these defaults. Each inserted setting includes a `tsdown <0.23 compatibility` comment with a documentation link and removal guidance. Explicit settings remain unchanged.

Keep these settings for the first `vp pack` run. After validation, review whether your package can adopt the new defaults:

- Removing `deps.resolveDepSubpath: true` [preserves external subpath imports as written](https://tsdown.dev/options/dependencies#deps-resolvedepsubpath). Check that consumers can resolve the emitted imports.
- Removing the inserted `attw.profile: 'strict'` selects the `esm-only` [resolution profile](https://tsdown.dev/options/lint#profiles). This skips `node10` and CommonJS resolution checks. Keep `strict` if your package requires those checks.

Remove each accepted setting's generated comment too. Run `vp pack` and your package's consumer checks after each change. Keep the setting when you cannot validate the result.

If your project uses a `tsdown.config.ts`, move its options into the `pack` block in `vite.config.ts`:

```ts [tsdown.config.ts] {4-6}
import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  dts: true,
  format: ['esm', 'cjs'],
});
```

```ts [vite.config.ts] {4-8}
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts'],
    dts: true,
    format: ['esm', 'cjs'],
  },
});
```

After merging, delete `tsdown.config.ts`. See the [Pack guide](/guide/pack) for the full configuration reference.

### lint-staged

Vite+ replaces lint-staged with its own `staged` block in `vite.config.ts`. `vp staged` reads its configuration from the `staged` block in `vite.config.ts`, not from standalone lint-staged configuration files. Standalone `.lintstagedrc` in non-JSON format and `lint-staged.config.*` are not migrated automatically.

Move your lint-staged rules into the `staged` block:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  staged: {
    '*': 'vp check --fix',
  },
});
```

When no existing hook policy owns the workflow, `vp migrate` can move supported lint-staged rules and remove the old configuration and dependency. If an existing hook tool is preserved, keep lint-staged in place until you convert that hook policy manually. See the [Commit Hooks](/guide/commit-hooks) and [Staged Config](/config/staged) for details.

### Git hook tools

The `vp migrate` command does not automatically convert Husky setups. When Husky is detected, Vite+ leaves its hooks, lifecycle scripts, configuration, and dependencies unchanged and shows a warning. You can migrate the project manually using the [Commit Hooks](/guide/commit-hooks).

Existing project-owned Vite+ hooks are also preserved. The default staged workflow is introduced only when no existing hook policy is found.

If your project currently uses `lefthook`, `simple-git-hooks`, or `yorkie`, `vp migrate` will leave your existing configuration alone and show a warning. This happens even if you choose to set up hooks during the prompt or include the `--hooks` flag.

If you want to move one of those tools over to Vite+ manually, you can follow these steps. First, move your staged-file commands into the `staged` block within `vite.config.ts`. Then, update your lifecycle script so it runs `vp config`. You will also need to create a Vite+ hook at `.vite-hooks/pre-commit` that runs `vp staged`. Run `vp hooks enable` (or `vp config`) to install the dispatcher and set `core.hooksPath`. Finally, once you have confirmed that the Vite+ hook is working as expected, you can remove the old tool's configuration and dependency.

Use `vp hooks status` to verify the dispatcher is active, and `vp hooks disable` if you need to turn it off again in this clone. You can find more details about the full Vite+ hook setup in the [Commit Hooks](/guide/commit-hooks).

## Examples

```bash
# Migrate the current project
vp migrate

# Migrate a specific directory
vp migrate my-app

# Run without prompts
vp migrate --no-interactive

# Write agent and editor setup during migration
vp migrate --agent claude --editor zed
```
