# Lint

`vp lint` and `vp check` use the version of Oxlint that comes with Vite+. Installing `oxlint` separately in your project does not change that version.

## Overview

`vp lint` is built on [Oxlint](https://oxc.rs/docs/guide/usage/linter.html), the Oxc linter. Oxlint is designed as a fast replacement for ESLint for most frontend projects and ships with built-in support for core ESLint rules and many popular community rules.

Use `vp lint` to lint your project, and `vp check` to format, lint and type-check all at once.

## Usage

```bash
vp lint
vp lint --fix
vp lint --type-aware
```

## Configuration

Put lint configuration directly in the `lint` block in the root `vite.config.ts` so all your configuration stays in one place. We do not recommend using `oxlint.config.ts` or `.oxlintrc.json` with Vite+.

`vp lint` finds its config from the working directory, so package directories without their own `lint` block use the root config. Relative file arguments retain their meaning. Use [`lint.overrides`](/guide/monorepo#root-config-with-overrides) for file- or package-specific rules instead of adding `lint` blocks to package configs.

`vp check` uses the workspace-root `lint` block when it exists, including from a package directory. Package configs cannot replace those lint settings in `vp check`.

An explicit `vp lint -c <path>` or `vp lint --config <path>` selects another config. Otherwise, Oxlint discovers the nearest `vite.config.*` file with a `lint` block. Supported extensions are `.js`, `.mjs`, `.ts`, `.cjs`, `.mts`, and `.cts`. Nested configs do not override settings for individual files.

For the upstream rule set, options, and compatibility details, see the [Oxlint docs](https://oxc.rs/docs/guide/usage/linter.html).

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    ignorePatterns: ['dist/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
```

By default, Oxlint's `correctness` category reports **warnings** (`'warn'`, exit code `0`). Setting `categories: { correctness: 'error' }` raises that category to errors, while some ESLint and TypeScript-ESLint recommended rules live outside `correctness` — including `pedantic`/`restriction` rules (for example `no-fallthrough`, `no-prototype-builtins`, and `typescript/no-empty-object-type`) and `nursery` JS rules such as `no-undef` (off by default in Oxlint). To match your ESLint rule set, run `vp migrate` (or `vp migrate --full` on an existing Vite+ project) and review skipped-rule warnings; when migrating manually, inspect effective ESLint rules for **both `.js` and `.ts` files** (for example with `eslint --print-config`) and configure supported equivalents explicitly, preserving each rule's effective severity and file scope before retiring ESLint. For example, with unmodified `js.configs.recommended` and `tseslint.configs.recommended` presets (where `tseslint.configs.recommended` disables `no-undef` and other TypeScript-checked JS rules only on `**/*.{ts,tsx,mts,cts}` files), keep `'no-undef': 'error'` at top level for JS files and disable TypeScript-redundant JS rules only inside a `['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts']` override.

Oxlint aliases `typescript/no-unused-vars`, `typescript/no-array-constructor`, and `typescript/no-unused-expressions` to the corresponding core rules. Do not disable the core rule in a TypeScript override, because turning off the core rule disables both.

### Vitest custom matcher types

When a `vite.config.*` has a `lint` block, Vite+ enables `vite-plus/vitest-matcher-types` by default. It reports Jest custom matcher declarations and incompatible Vitest 5 `Assertion`/`Matchers` augmentations, including the legacy `Assertion<T> extends CustomMatchers<T>` shape. For synchronous matchers, declare `Matchers<R>` and return `R`. Use `Matchers<R, T>` if the declaration needs the received type `T`. An interface with only async matchers can omit both parameters and return `Promise<void>` from each method. See [Migrating from Jest](/guide/migrate-jest#custom-matchers-and-testing-library-jest-dom) and [Vitest 5 matcher types](/guide/vitest-v5).

During a staged migration, the rule allows Jest matcher declarations while a script in the nearest `package.json` runs Jest, for example with `jest --ci` or `vp exec jest --ci`. A workspace root can select a member with `jest --projects` or a literal `projects` entry in the root `package.json` or Jest config. A directory path or a project object with `rootDir` can select a member that has no Jest config of its own. The rule also recognizes paths to member config files and the `<rootDir>` prefix. It never executes the config. If the root runs Jest and project selection is unclear, the rule allows Jest declarations only in members that have their own Jest config and no `vp test` script. The rule still checks Vitest declarations in that member and Jest declarations in other packages that have switched to `vp test`. Leftover `jest` or `@types/jest` dependencies alone do not disable the check.

The rule checks declarations syntactically, so it also catches a wrong matcher result type when an ordinary `tsc --noEmit` passes because callers discard the result. It does not enable type-aware linting or unrelated import rewrites. Reusable packages that support multiple Vitest versions keep their compatibility declarations. Set `'vite-plus/vitest-matcher-types': 'off'` to opt out explicitly. An `extends` entry controls the inherited config; an `overrides` entry controls its matching files.

## Type-Aware Linting

We recommend enabling both `options.typeAware` and `options.typeCheck` in the `lint` block:

- `options.typeAware: true` enables type-aware lint rules that require TypeScript type information (such as `typescript/no-floating-promises`)
- `options.typeCheck: true` also reports TypeScript compiler type errors during `vp lint` and `vp check`

Vite+ uses [tsrs](https://github.com/oxc-project/tsrs), a Rust port of the TypeScript 7 compiler. Its `tsrs-lint` executable gives Oxlint access to type information and allows type checking directly via `vp lint` and `vp check`.

## JS Plugins

If you are migrating from ESLint and still depend on a few critical JavaScript-based ESLint plugins, Oxlint has [JS plugin support](https://oxc.rs/docs/guide/usage/linter/js-plugins) that can help you keep those plugins running while you complete the migration.

JS Plugins also enable [writing your own custom rules](https://oxc.rs/docs/guide/usage/linter/writing-js-plugins.html) for Oxlint.

### Writing Your Own Rules

Import the plugin authoring API from `vite-plus/lint/plugins`:

```js [lint/my-plugin.js]
import { definePlugin, defineRule } from 'vite-plus/lint/plugins';

const noFoo = defineRule({
  meta: { messages: { noFoo: 'Do not name things "foo".' } },
  create(context) {
    return {
      Identifier(node) {
        if (node.name === 'foo') {
          context.report({ node, messageId: 'noFoo' });
        }
      },
    };
  },
});

export default definePlugin({
  meta: { name: 'my' },
  rules: { 'no-foo': noFoo },
});
```

Register it under `lint.jsPlugins` and enable its rules:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  lint: {
    jsPlugins: ['./lint/my-plugin.js'],
    rules: {
      'my/no-foo': 'error',
    },
  },
});
```

For rule tests, `RuleTester` is available from `vite-plus/lint/plugins-dev`.

Both entrypoints re-export the copy that ships with Vite+. The API therefore always matches the bundled Oxlint.

Use them instead of adding `@oxlint/plugins` or `oxlint` as a direct dependency. A separately pinned copy can drift from the linter that loads your plugin. It also does not resolve from a plugin file under pnpm's strict layout, unless every package that holds a plugin declares it.

`vp migrate` rewrites existing `oxlint` and `@oxlint/plugins` imports for you. See [Oxlint JS Plugin Imports](/guide/migrate-rules#oxlint-js-plugin-imports). The `vite-plus/prefer-vite-plus-imports` rule reports any that come back.

A plugin that you publish to npm is different, because its users may not use Vite+. See [Writing Plugins](./writing-plugins.md#oxlint-plugins).
