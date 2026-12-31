<script setup lang="ts">
import { migrationPrompt, upgradePrompt } from '../.vitepress/theme/data/site-migration-prompts.ts';
</script>

# Migrate to Vite+

`vp migrate` helps move existing projects onto Vite+.

## Overview

This command is the starting point for consolidating separate Vite, Vitest, Oxlint, Oxfmt, ESLint, Prettier, tsdown, tsup, tsx, oxnode, and ts-node setups into Vite+.

Use it when you want to take an existing project and move it onto the Vite+ defaults instead of wiring each tool by hand.

## Manual Migration Checklist

Run `vp migrate` before adding `vite-plus` to `package.json` (without global `vp`, run `npx --package=vite-plus vp migrate`; [Usage](#usage)). Otherwise it defaults to [upgrade-only mode](./migrate-rules.md#upgrade-vs-full-setup) (skips setup and standalone Oxlint/Oxfmt merges) — pass `--full` for full setup.

If you migrate without `vp migrate`, cover each item. [Migration Rules](./migrate-rules.md) describes each step in full.

1. **Dependencies:** Add `vite-plus` to `devDependencies`, keep `typescript`, and remove replaced standalone tools (`eslint`, `@eslint/js`, `typescript-eslint`, `eslint-config-prettier`, `prettier`, `oxlint`, `oxfmt`, `tsdown`, `tsup`, `tsx`, `oxnode`, `ts-node`, `husky`, `lint-staged`, and `vitest`). Check the imports in step 2 before removing `vitest`. Keep `oxlint` or `oxfmt` while a file still imports it, such as `defineConfig` in `oxlint.config.ts`. For Husky / lint-staged, defer removing hook tools and configs until the new hooks are verified — see [Git hook tools](#git-hook-tools).
2. **Imports.** Check the source files as well as the config.
   - **Tests and setup files.** Change `from 'vitest'` to `from 'vite-plus/test'` in all tests and setup files, even on Vitest 5. Change `declare module 'vitest'` to `declare module 'vite-plus/test'` too, and make sure that the file imports `vite-plus/test`. A hoisted copy of `vitest` can let `vp test` pass with an undeclared dependency. Use `vite-plus/prefer-vite-plus-imports` (step 4) to find missed imports.
   - **Config and build files.** Import `defineConfig` from `vite-plus` in place of `vite` or `vitest/config`. Change `tsdown` imports to `vite-plus/pack`.
   - **Vitest subpaths.** Use `vite-plus/test/node` for `vitest/reporters` and `vitest/coverage`, `vite-plus/test/runtime` for `vitest/environments` and `vitest/snapshot`, and `vite-plus/test/mocker` for `vitest/mocker`. See [Vitest entry points](./vitest-v5.md#entry-points-and-packages) for the full list.
   - **Direct dependencies.** Check [preserved references](./migrate-rules.md#what-is-never-rewritten) such as `"types": ["vitest/globals"]`, `vitest/package.json`, and `vitest` imports in packages declaring `@nuxt/test-utils`. If any remain, [keep a direct `vitest` dependency](./migrate-rules.md#when-vitest-is-directly-required) at Vite+'s exact bundled version.
   - **Vitest 4 → 5 manual steps:** `vp migrate` adds `clearMocks: false` and `perFile: true` compatibility settings ([with exceptions](./vitest-v5.md#preserve-existing-behavior)) and rewrites simple `test.sequential` and `toThrow('')`, but by default exits `0` with `REVIEW` items you must still fix. Read the `REVIEW` messages and `node_modules/vite-plus/docs/guide/vitest-v5.md` locally even when web URLs are unreachable. Update custom matcher declarations from `Assertion<T>` to `Assertion<R, T>` (`R` = return type first, `T` = received type second, e.g. `R extends void | Promise<void> = void, T = unknown`) or declare methods on `Matchers<R, T>` — generic parameter **defaults must match** or TypeScript reports `TS2428`. Upgrade `@testing-library/jest-dom` to `>=8.0.0` for Vitest 5. If `tsc --noEmit` still reports `TS2428`/`TS2320` inside library `.d.ts` files, set `skipLibCheck: true` and check matcher types in `.ts` files with `@ts-expect-error` probes, never `.d.ts`. Register jest-dom matchers with `import '@testing-library/jest-dom/vitest'` in a file listed in `test.setupFiles` or in each test file that uses them. Await or return every `resolves`/`rejects` assertion, and the promise of any callback that contains one, so that the test or hook waits for the whole chain (unawaited assertions fail tests in Vitest 5). `forEach` ignores returned promises: use `for...of` with `await`, or `await Promise.all(items.map(...))`. Also run `npm run typecheck` and `npm run test:cov` — `vp test` passing alone does not prove types or coverage thresholds survived.
   - **From Jest ([Jest migration guide](./migrate-jest.md)):** `vp migrate` only warns about Jest and leaves Jest tests and packages alone. Move `jest.config.*` into `test` in `vite.config.ts` (merge `setupFiles` and `setupFilesAfterEnv` into `test.setupFiles`, map `moduleNameMapper` entries with `resolve.alias` for shared paths and `test.alias` for test-only mocks such as SVG replacements, use absolute paths and anchor extension regexes with `^.*`, set `test.environment: 'jsdom'`, and delete `jest.config.*` and `vitest.config.*` so neither shadows `vite.config.ts`). Rewrite `jest.*` calls to `vi` and import test APIs from `vite-plus/test`, replacing `'jest'` in `tsconfig.json` `types` with `'vite-plus/test/globals'` (and `test.globals: true` for globals like `vi` and `expect` used without imports, or explicit `vite-plus/test` imports). Switch setup imports to `@testing-library/jest-dom/vitest` (never the Jest root entry) and re-declare `declare namespace jest` custom matcher types on `interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>` in `declare module 'vite-plus/test'` with `import 'vite-plus/test'`. Synchronous matchers return `R` and asynchronous matchers return `Promise<void>`. Remove `jest`, `ts-jest`/`babel-jest`, `@types/jest`, and `jest-environment-*` once `npm test` (`vp test`), `npm run typecheck`, and `vp build` pass.
3. **Configuration:** Move `eslint.config.*`, `.prettierrc*`, `.oxlintrc.json`, `.oxfmtrc.json`, `tsdown.config.*`, `tsup.config.*`, `jest.config.*`, and `.lintstagedrc*` / `lint-staged.config.*` into `lint`, `fmt`, `pack`, `test`, and `staged` in `vite.config.ts`, then delete the standalone config files. Defer deleting legacy hook configs until verified — see [Git hook tools](#git-hook-tools). Vite+ does not read `.oxlintrc.json`, `.oxfmtrc.json`, `oxlint.config.ts`, `oxfmt.config.ts`, `jest.config.*`, or standalone lint-staged configs. To keep `oxlint.config.ts` or `oxfmt.config.ts`, [import it in `vite.config.ts`](./migrate-rules.md#oxlint-and-oxfmt-typescript-configs). Keep test configuration in `vite.config.ts`: Vitest loads `vitest.config.*` **before** `vite.config.*` and ignores `test` settings in `vite.config.ts` while `vitest.config.*` exists.
   - **From ESLint ([details](#eslint)):** Oxlint's default `correctness` category reports **warnings** (exit 0) and omits recommended rules in `pedantic`/`restriction`/`nursery` (`no-fallthrough`, `no-prototype-builtins`, `typescript/no-empty-object-type`, JS `no-undef`). Inspect effective ESLint rules for **both `.js` and `.ts` files** (e.g. `eslint --print-config`), preserve each rule's severity and scope (for unmodified recommended presets, keep JS `'no-undef': 'error'` at top level and disable TS-redundant JS rules only in a TS override), set `options: { typeAware: true }` for type-aware rules, and **do not** disable core `no-unused-vars`, `no-array-constructor`, or `no-unused-expressions` in TS overrides (Oxlint aliases `typescript/*` to them).
   - **From Prettier ([details](#prettier)):** Copy options into `fmt` (or run `vp fmt --migrate=prettier`, then verify `fmt` before deleting Prettier files). Set `printWidth` and `sortPackageJson` explicitly when matching Prettier defaults (Oxfmt defaults to `100` and `true` vs. Prettier's `80` and `false`), and move `.prettierignore` entries into `fmt.ignorePatterns`.
   - **From tsup ([details](#tsup)):** Move `noExternal` → `deps.alwaysBundle` and `external` → `deps.neverBundle`; set `fixedExtension: false` when `"type": "module"` `package.json` exports point to `.js`/`.d.ts`; update `tsconfig.json` `include`.
   - **From tsx ([details](#tsx)):** Use `vpx <file>`, `vpx --watch <file>` (never `vpx watch` or `-w`), `node --import vite-plus/register`, and keep `#!/usr/bin/env vpx` in shebangs.
   - **From Husky / lint-staged ([details](#git-hook-tools)):** Copy staged rules into `staged` and `.husky/` hooks into `.vite-hooks/` (replace `lint-staged` with `vp staged` and strip any Husky v8 `_/husky.sh` bootstrap line). Remove `husky` and update `prepare` right before `vp hooks enable --replace-husky`; wait until `vp hooks status` reports `.vite-hooks/_` and `git hook run pre-commit` succeeds before deleting `.husky/`, `lint-staged`, and legacy hook tools/configs (follow the full 6-step order in [Git hook tools](#git-hook-tools)).
4. **Import check:** Enable the Vite+ lint rule so that `vp lint` reports any `vitest` import that remains:

   ```ts
   lint: {
     jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
     rules: { 'vite-plus/prefer-vite-plus-imports': 'error' },
   },
   ```

5. **Scripts:** Change `vite` to `vp dev`, `vite build` to `vp build`, `vite preview` to `vp preview`, `vitest` to `vp test`, `eslint` to `vp lint` (drop ESLint-only flags such as `--cache`), `oxlint` to `vp lint`, `prettier --write` to `vp fmt`, `prettier --check` to `vp fmt --check`, `oxfmt` to `vp fmt`, `tsdown` / `tsup` to `vp pack`, `tsx <file>` to `vpx <file>`, `tsx watch <file>` to `vpx --watch <file>` (never `vpx watch` or `-w`), `node --import tsx` to `node --import vite-plus/register`, `#!/usr/bin/env tsx` to `#!/usr/bin/env vpx`, `lint-staged` to `vp staged`, and `prepare: "husky"` to `"(vp config || echo skipped)"` (never put `--replace-husky` in `prepare`). Keep compatible arguments. In the root of a workspace, `vp build` [can build another package](./migrate-rules.md#package-script-rewrite-rules). If the root is your app, use `vp -C . build` and the same for the others.
6. **Validation:** Search your source, test, and script files for remaining eligible `'vitest'`, `'tsdown'` (including subpaths and dynamic `import()`), or config `'vite'` specifiers (excluding [preserved cases](./migrate-rules.md#what-is-never-rewritten); `vp test` still resolves bundled/hoisted `vitest` silently if `vite-plus/prefer-vite-plus-imports` is not enabled). Also search your scripts, CI workflows, and hooks for commands that still run a removed tool, such as `npx eslint` or `pnpm exec tsdown`. Then run `vp install`, `vp check`, and `vp test`, plus `vp build` for applications (`vp -C . build` if the app is in the root of a workspace) or `vp pack` for libraries, and `vp hooks status`, `vp staged`, and `git hook run pre-commit` when migrating hooks.

## Usage

```bash
vp migrate
vp migrate <path>
vp migrate --no-interactive
vp migrate --no-interactive --strict

# Without global `vp` installed (do not run `npx vite-plus migrate`):
npx --package=vite-plus vp migrate --no-interactive
# Skip optional hooks, agent, and editor setup files:
npx --package=vite-plus vp migrate --no-interactive --no-hooks --no-agent --no-editor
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

- `--agent <name>` writes agent instructions into the project. Use `agents` for `AGENTS.md`, or `claude`, `gemini`, `copilot`, `cursor`, or `jetbrains`. Separate multiple names with commas.
- `--no-agent` skips agent instruction setup
- `--editor <name>` writes editor config files into the project for `vscode`, `zed`, or `jetbrains`
- `--no-editor` skips editor config setup
- `--hooks` sets up pre-commit hooks, also when they [replace existing hooks](#git-hook-tools) in `.git/hooks`
- `--no-hooks` skips hook setup
- `--no-interactive` runs the migration without prompts
- `--strict` changes a successful exit code from `0` to `1` if the migration report contains warnings. The command prints the report first and keeps all changes.
- `--full` - Also run full setup (ESLint, Prettier, tsup, tsx, oxnode, ts-node, hooks, agent) when `vite-plus` is already in `package.json`; without `--full`, existing Vite+ projects run upgrade-only

By default, warnings do not change the exit code. `--strict` counts warnings in the current migration report, including unsupported object-form `manualChunks`, Vitest `REVIEW` items, and pending build approvals. Warnings recorded on an up-to-date project still count. Existing failures keep their exit codes.

Informational messages, setup hints, and **Manual follow-up** steps alone do not count. The same applies to warnings printed only during setup. For example, when `--hooks` detects [Husky](#git-hook-tools), it warns that it will keep the existing hooks. That warning alone leaves the exit code at `0`.

`--strict` does not run additional checks. An up-to-date project can skip the Rolldown compatibility check, so a rerun can exit `0` even if object-form `manualChunks` remains. Run `vp build` separately to verify the result.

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

- For projects that do not use Vite+ yet, upgrade to Vite 7+ and Vitest 4+ first, and to electron-vite 6+ if the project uses it
- Make sure you understand any existing lint, format, or test setup that should be preserved

After running the migration:

- Run `vp install`
- Run `vp check`
- Run `vp test`
- Run `vp build` (or `vp -C . build` if your app is in the root of a workspace, or `vp pack` if you are building a library)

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

Use an existing Node.js runtime that satisfies `^22.18.0 || ^24.11.0 || >=26.0.0`. Run the target migrator through your package manager without adding it to the project first. For the `1.12.0` release:

::: code-group

```bash [pnpm]
pnpm dlx --package=vite-plus@1.12.0 vp migrate --no-interactive
```

```bash [npm]
npx --package=vite-plus@1.12.0 vp migrate --no-interactive
```

:::

Replace `1.12.0` with your target release. For a preview, use the version from the PR and pass `--registry=https://registry-bridge.viteplus.dev` to `pnpm` or `npx` before the `vp` command. Keep the version in `--package` explicit so you run the target migrator rather than the old local CLI.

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

If you are migrating manually, update all the imports to `vite-plus/test*` (mapping `vitest/reporters` and `vitest/coverage` to `vite-plus/test/node` and `vitest/environments`/`vitest/snapshot` to `vite-plus/test/runtime`, per the table in [Entry points and packages](./vitest-v5.md#entry-points-and-packages)) instead of `vitest/*` blindly:

Also review these Vitest 4 → 5 manual items that `vp migrate` only flags with `REVIEW` (or handles via temporary v4 compatibility settings) even when it exits `0`:

- **Custom matcher augmentations and jest-dom types:** `interface Assertion<T>` becomes `interface Assertion<R extends void | Promise<void> = void, T = unknown>` with synchronous methods returning `R` and asynchronous methods returning `Promise<void>`, or use `interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>` — `Matchers` avoids generic-default clashes. Keep augmentation generic parameter defaults identical across merged declarations (`TS2428` otherwise). Upgrade `@testing-library/jest-dom` to `>=8.0.0` (Vitest 5 peer range) to remove its `TS2428` errors. Set `skipLibCheck: true` when `tsc --noEmit` still reports `TS2428`/`TS2320` in `node_modules` `.d.ts` files, and see the [review checklist](./vitest-v5.md#review-checklist) when it rejects valid jest-dom calls. Register jest-dom matchers with `import '@testing-library/jest-dom/vitest'` in a file listed in `test.setupFiles` or in each test file that uses them. For type checking, include the TypeScript setup file in `tsconfig.json` or add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. The `types` entry loads declarations only. For `tsconfig.json` `types` globals use `'vite-plus/test/globals'` instead of `'vitest/globals'` so `vitest` is not required as a direct dependency.
- **Unawaited async assertions:** `expect(promise).resolves.toBe(...)` inside a non-`async` callback (for example inside `.then(() => { ... })`) fails in Vitest 5. Await or return the assertion in the callback, and await or return the `.then(...)` call too, so that the test or hook waits for the whole chain. `forEach` ignores returned promises, so use `for...of` with `await`, or `await Promise.all(items.map(...))`. With `lint.options.typeAware` enabled, `vp lint` flags many of these through `typescript/no-floating-promises`, but not a promise that you assign to a variable or return to a caller that ignores it, such as `forEach`.
- **Mock history (`clearMocks`):** Vitest 5 enables `clearMocks: true` by default. Tests that assert calls made in setup or `beforeAll` need `test.clearMocks: false` (which `vp migrate` adds as a compatibility setting, [with exceptions](./vitest-v5.md#preserve-existing-behavior)) or explicit mock setup.
- **Coverage thresholds and versions:** keep `@vitest/coverage-v8` at the exact bundled Vitest version (`5.1.2`). If `coverage.thresholds` sets `perFile: true`, set it in each glob threshold too, because Vitest 5 no longer inherits it. `vp migrate` does this only for thresholds written directly in the config. With `mergeConfig`, a spread, your own wrapper function, or a variable for `coverage` or `thresholds`, [check them yourself](./vitest-v5.md#preserve-existing-behavior). Verify coverage fails when a source file drops below threshold.
- **`vitest.config.*` precedence:** `vp migrate` does not delete an existing `vitest.config.*`. Vitest loads `vitest.config.*` ahead of `vite.config.*`, so move `test` settings into `vite.config.ts` and remove `vitest.config.*` to have a single test configuration.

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

`vp migrate` also moves `declare module 'vitest'` to `declare module 'vite-plus/test'`. [A declaration stays](./migrate-rules.md#declarations-that-tests-still-use) if tests still use the `vitest` types. Its package then needs a direct `vitest` dependency at Vite+'s exact bundled version.

### Jest

`vp migrate` does not automatically migrate Jest: it detects `jest` and `jest.config.*` and prints a warning pointing to this bundled guide at `node_modules/vite-plus/docs/guide/migrate-jest.md`.

Follow the [Jest migration guide](./migrate-jest.md) to move `jest.config.*` into `test` in `vite.config.ts`, convert `jest.*` APIs to `vi` imported from `vite-plus/test`, port `moduleNameMapper` (anchoring extension regexes with `^.*` and absolute replacements) and setup files, switch `@testing-library/jest-dom` to `@testing-library/jest-dom/vitest`, replace `'jest'` globals types in `tsconfig.json`, and remove `jest`, `ts-jest`/`babel-jest`, `@types/jest`, and `jest-environment-*`.

### ESLint

`vp migrate` (or `vp migrate --full` on an existing Vite+ project) converts the root ESLint flat config (`eslint.config.*`) into the `lint` block in `vite.config.ts` using `@oxlint/migrate` (with `--with-nursery` so nursery rules such as `no-undef` are preserved, plus `--type-aware` when root `tsconfig*.json` files do not use `baseUrl`), removes replaced ESLint dependencies that project files do not import and ESLint config files across the workspace, and rewrites `eslint` scripts to `vp lint`. In monorepos with package-level ESLint configs not imported by the root config, save those package-specific rules before migrating and add them to root `lint.overrides` afterward (adding a custom `lint` block before running `vp migrate` causes it to leave the converted root config in `.oxlintrc.json` for manual merging).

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

`vp migrate` (or `vp migrate --full` on an existing Vite+ project) handles the full Prettier migration: it runs `vp fmt --migrate=prettier`, deletes old Prettier config files (`.prettierrc*`, `prettier.config.*`), removes `prettier`, its plugins, and its shareable configs from `devDependencies` unless project files [still use them](./migrate-rules.md#dependency-rules), and rewrites `prettier` scripts in `package.json` to `vp fmt`. It preserves Prettier when the config format is unsupported, a custom `fmt` block already exists, or `vite.config.ts` has a form that the migration cannot edit, such as `export default createConfig()`. It also removes `eslint-plugin-prettier` and its `prettier/prettier` rule from the converted lint config. If ESLint stays in the project and that plugin is installed, `prettier` and its config files stay too.

Standalone `vp fmt --migrate=prettier` only converts the Prettier config and merges it into the `fmt` block in `vite.config.ts` (and skips conversion if a `fmt` block already exists). Verify that your settings were merged into `fmt` (merging them manually if skipped) before deleting the old Prettier config files, removing `prettier` dependencies, and rewriting `package.json` scripts.

When migrating manually:

- **Options and defaults:** Move Prettier options into `fmt` in `vite.config.ts` and delete the standalone config file. Oxfmt defaults to `printWidth: 100` (Prettier: `80`) and `sortPackageJson: true` (Prettier: `false`), so set them explicitly if you want to preserve Prettier's defaults.
- **Ignore patterns:** Oxfmt loads `.prettierignore` from the current working directory by default (unless `--ignore-path` is passed), so copying its entries into `fmt.ignorePatterns` in root `vite.config.ts` and removing `.prettierignore` is recommended when running `vp fmt` from subdirectories.
- **Dependencies and scripts:** Remove `prettier`, its plugins (such as `prettier-plugin-tailwindcss` and `@prettier/plugin-xml`), and its shareable configs (such as `@acme/prettier-config`) from `devDependencies`. If `lint.jsPlugins` contains `eslint-plugin-prettier`, remove that entry, the `prettier/prettier` rule, and the package too. Rewrite `prettier --write` to `vp fmt` and `prettier --check` to `vp fmt --check`.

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

### tsup

Move `tsup.config.*` options into the `pack` block in `vite.config.ts`, delete `tsup.config.*`, remove `tsup` from `devDependencies`, and rewrite `tsup` scripts to `vp pack`. Update `tsconfig.json` `include` if it listed `tsup.config.ts` (replace it with `vite.config.ts`).

| `tsup` option     | `vp pack` (`tsdown`) option                                                               |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `noExternal`      | `deps.alwaysBundle`                                                                       |
| `external`        | `deps.neverBundle`                                                                        |
| `publicDir: true` | `copy: { from: 'public', rename: '.' }` (`copy: 'public'` creates `dist/public`)          |
| `bundle: false`   | `unbundle: true`                                                                          |
| `outExtension`    | `outExtensions` (receives normalized `format`, e.g. `format === 'es'` instead of `'esm'`) |

If `publicDir` is a string, use that path as `from`: `publicDir: 'assets'` becomes `copy: { from: 'assets', rename: '.' }`.

Common options such as `entry`, `format`, `dts`, `sourcemap`, `clean`, and `banner` carry over directly.

- **Output extensions (`fixedExtension: false`):** `vp pack` (tsdown) defaults to `fixedExtension: true` on Node, emitting `.mjs`/`.d.mts` and `.cjs`/`.d.cts`. For `"type": "module"` libraries whose `package.json` `exports`, `module`, or `types` point to `./dist/*.js` and `./dist/*.d.ts`, set `fixedExtension: false` in `pack` (or update `package.json` to `.mjs`/`.d.mts`).
- **Bundling hints (`deps.onlyBundle: false`):** When bundling a runtime dependency with `deps.alwaysBundle` and `dts: true`, set `deps.onlyBundle: false` to silence bundling hints without triggering unused-entry notices on the declaration pass.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    fixedExtension: false,
    deps: {
      alwaysBundle: ['bundled-pkg'],
      onlyBundle: false,
    },
  },
});
```

See the [Pack guide](/guide/pack) and [Pack Config](/config/pack) for details.

### tsdown

`vp migrate` updates supported static options in `pack` blocks and `tsdown.config.*` for tsdown 0.23. This also runs for existing Vite+ projects and workspace packages without `--full`. See [Pack Configuration](./migrate-rules.md#pack-configuration) for the option mappings and cases that require manual review.

When the project's installed tsdown version is older than 0.23 or cannot be determined, the transform preserves earlier defaults by inserting `deps.resolveDepSubpath: true` and, when ATTW checks are enabled, `attw.profile: 'strict'` if these settings are absent. For Vite+ pack configs, it reads the installed `vite-plus/dist/toolchain.json`. This includes `tsdown.config.*` files that already import `vite-plus/pack` before migration rewrites imports. Standalone tsdown configs use their installed tsdown version. Older Vite+ installations without this manifest retain the legacy defaults. Projects already using tsdown 0.23 or later do not receive these defaults. For an installed standalone tsdown older than 0.16, builds for Node.js also get `fixedExtension: false` to keep their file names, unless a workspace root config sets another value. Without a config file, use `vp pack --no-fixed-extension`; if tsdown is not installed, set the option yourself. Each inserted setting includes a `tsdown <0.23 compatibility` or `tsdown <0.16 compatibility` comment with a documentation link and removal guidance. Explicit settings remain unchanged.

Keep these settings for the first `vp pack` run. After validation, review whether your package can adopt the new defaults:

- Removing `deps.resolveDepSubpath: true` [preserves external subpath imports as written](https://tsdown.dev/options/dependencies#deps-resolvedepsubpath). Check that consumers can resolve the emitted imports.
- Removing the inserted `attw.profile: 'strict'` selects the `esm-only` [resolution profile](https://tsdown.dev/options/lint#profiles). This skips `node10` and CommonJS resolution checks. Keep `strict` if your package requires those checks.
- Removing `fixedExtension: false` [switches the output](https://tsdown.dev/reference/api/Interface.UserConfig#fixedextension) to fixed `.mjs` and `.cjs` extensions. Update the paths in `package.json` too.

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

### tsx

Replace `tsx` commands with `vpx` and remove `tsx` from `devDependencies` once nothing references it:

| `tsx` usage          | Vite+ equivalent                                   |
| -------------------- | -------------------------------------------------- |
| `tsx <file>`         | `vpx <file>`                                       |
| `tsx watch <file>`   | `vpx --watch <file>` (not `vpx watch` or `vpx -w`) |
| `node --import tsx`  | `node --import vite-plus/register`                 |
| `#!/usr/bin/env tsx` | `#!/usr/bin/env vpx`                               |

- **Shebang scripts without global `vp`:** Keep `#!/usr/bin/env vpx` — do not replace it with `#!/usr/bin/env -S node --import vite-plus/register`. When `vite-plus` is only installed locally without global `vp`, execute shebang scripts via `npm run <script>`, `vp run`, or `PATH="$PWD/node_modules/.bin:$PATH" ./scripts/foo.ts` — the same way `#!/usr/bin/env tsx` works.

See [Coming from tsx](/guide/vpx#coming-from-tsx) and [tsx to `vpx`](./migrate-rules.md#tsx-to-vpx) for compiler and watch-mode differences.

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

If a rule runs `vp lint` or `vp fmt` instead, add `--no-error-on-unmatched-pattern` to the command. Otherwise, a commit fails if the command ignores all staged files that it gets. See [Staged Config](/config/staged).

When no existing hook policy owns the workflow, `vp migrate` can move supported lint-staged rules and remove the old configuration and dependency. If `vite.config.ts` already has a `staged` block, it keeps the `lint-staged` rules in `package.json` and skips the hook setup. Merge those rules manually. If an existing hook tool is preserved, keep lint-staged in place until you convert that hook policy manually. See the [Commit Hooks](/guide/commit-hooks) and [Staged Config](/config/staged) for details.

### Git hook tools

The `vp migrate` command does not automatically convert Husky setups. When Husky is detected, Vite+ leaves its hooks, lifecycle scripts, configuration, and dependencies unchanged and shows a warning. You can migrate the project manually using the [Commit Hooks](/guide/commit-hooks).

Existing project-owned Vite+ hooks are also preserved. The default staged workflow is introduced only when no existing hook policy is found. If the project still formats with Prettier, its command is `vp check --fix --no-fmt`, so commits don't reformat files with Oxfmt. With `fmt` settings in `vite.config.ts`, this applies if a script or a task runs Prettier, or if the migration kept your Prettier config. Remove `--no-fmt` from the command when you replace Prettier. The command stays `vp check --fix` if a script or a task in `vite.config.ts` runs `vp fmt`, `oxfmt`, or `vp check` without `--no-fmt`. It also stays if `vite.config.ts` has its own `check` settings, or if migration can't tell without running that file, for example because it imports its settings.

`vp migrate` sets up the pre-commit hook only if the `staged` rules are written in place in `vite.config.ts`, as an object or a function. If `staged` is a variable, a call, or a condition, it can be `undefined`, and `vp staged` would stop each commit. In that case, migration skips the hook setup and shows a warning. If your `prepare` or `postinstall` script already runs `vp config`, migration does the same setup as that command: it installs the dispatcher and sets `core.hooksPath`, but adds no pre-commit hook. Write the rules in `staged`, or [add the pre-commit hook](/guide/commit-hooks#vp-staged) yourself. If the value can be `undefined`, the hook must check the same condition before it runs `vp staged`. Then run `vp migrate --hooks`.

If your project uses another hook tool, `vp migrate` leaves your existing configuration alone and shows a warning. This happens even if you choose to set up hooks during the prompt or include the `--hooks` flag. Vite+ finds these tools in two ways:

- `package.json` has a dependency or a top-level field named `lefthook`, `simple-git-hooks`, or `yorkie`.
- The project has a config file of `lefthook`, `pre-commit`, or `prek`, such as `lefthook.yml`, `.pre-commit-config.yaml`, or `prek.toml`. For `pre-commit` and `prek`, Vite+ checks only the config file, not `package.json`.

`vp migrate` also skips hook setup with a warning when Git already runs hooks from `.git/hooks`, such as hooks that you wrote yourself or that `git lfs install` added. Git ignores that directory once Vite+ sets `core.hooksPath`. To keep these hooks, copy them into `.vite-hooks/`, then run `vp migrate --hooks`. Vite+ runs them with `sh` and ignores the shebang, so call a script in another language from a small `sh` hook, such as `bash scripts/pre-commit.sh`. Vite+ supports [these hook names](/guide/commit-hooks#vp-hooks). Without the copy, `--hooks` replaces the hooks.

If `.vite-hooks/` already has a hook with a supported name, the project already uses Vite+ hooks. `vp migrate` then ignores hook tool config files and the hooks in `.git/hooks`, but it still checks `package.json`.

While your existing hooks stay active, `vp migrate` keeps the `oxlint`, `oxfmt`, and `vitest` dependencies that they run, and the [Oxlint and Oxfmt configs](/guide/migrate-rules#references-to-oxlint-and-oxfmt-configs) that they read. This includes the commands in the lint-staged and nano-staged configs that the hooks use, in any directory or behind `--config`, and in the local scripts and `package.json` scripts that the hooks start. It does not keep other tools that it replaces, such as ESLint, but the migration report lists the hooks that still run them.

To migrate from Husky (or another hook tool) manually, follow these steps in order:

1. Copy staged-file commands into `staged` in `vite.config.ts` (updating `oxlint`, `oxfmt`, `eslint`, or `prettier` commands to `vp lint --fix`, `vp fmt`, or `vp check --fix`). Add `--no-error-on-unmatched-pattern` to `vp lint` and `vp fmt`; otherwise they fail if they ignore every staged file passed to them. `vp check --fix` doesn't need this option. Keep `.lintstagedrc*`, `lint-staged.config.*`, `package.json#lint-staged`, the `lint-staged` dependency, and any standalone tools and configs still invoked by the active hook (such as `oxlint`, `oxfmt`, `eslint`, or `prettier`) intact until `vp hooks status` reports `.vite-hooks/_` and `git hook run pre-commit` succeeds.
2. Copy hook scripts from `.husky/` into `.vite-hooks/`, replacing `lint-staged` with `vp staged` and removing any Husky v8 bootstrap line (`. "$(dirname -- "$0")/_/husky.sh"`) because `.vite-hooks/` does not ship `_/husky.sh`. Only standalone POSIX `sh` hooks (such as Husky v9 hooks, including `commit-msg`) copy over unchanged with Git arguments like `$1` forwarded. Keep `.husky/` intact as a fallback until the switch is verified.
3. Remove `husky` from `package.json` and update `"prepare": "(vp config || echo skipped)"` (never put `--replace-husky` in `prepare`). Removing `husky` from `package.json` is required before running `--replace-husky`.
4. Run `vp hooks enable --replace-husky` to switch `core.hooksPath` to `.vite-hooks/_`. Note that `--replace-husky` skips without switching—while still exiting `0`—when safeguards such as linked worktrees apply; if it skips, restore `husky` and `"prepare"` in `package.json` or resolve the reported safeguard before retrying.
5. Verify that `vp hooks status` reports `.vite-hooks/_`, then test the hooks with `vp staged` and `git hook run pre-commit` (and `git hook run commit-msg -- <file>` if applicable) without creating test commits.
6. Remove `.husky/`, legacy lint-staged config files (`.lintstagedrc*`, `lint-staged.config.*`, or `package.json#lint-staged`), the `lint-staged` dependency, and any standalone tools and configs previously kept for the old hook (such as `oxlint`, `oxfmt`, `eslint`, or `prettier`) only after `vp hooks status` reports `.vite-hooks/_` and `git hook run pre-commit` (and any other migrated hooks) succeeds.

Use `vp hooks disable` if you need to turn hooks off again in this clone. You can find more details about the full Vite+ hook setup in [Commit Hooks](/guide/commit-hooks).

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
