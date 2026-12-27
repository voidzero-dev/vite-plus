# Format

`vp fmt` and `vp check` use the version of Oxfmt that comes with Vite+. Installing `oxfmt` separately in your project does not change that version.

## Overview

`vp fmt` is built on [Oxfmt](https://oxc.rs/docs/guide/usage/formatter.html), the Oxc formatter. Oxfmt has full Prettier compatibility and is designed as a fast drop-in replacement for Prettier.

Use `vp fmt` to format your project, and `vp check` to format, lint and type-check all at once.

## Usage

```bash
vp fmt
vp fmt --check
vp fmt . --write
```

## Configuration

Put formatting configuration directly in the `fmt` block in the root `vite.config.ts` so all your configuration stays in one place. We do not recommend using `.oxfmtrc.json` with Vite+.

`vp fmt` finds its config from the working directory, so package directories without their own `fmt` block use the root config. Relative file arguments retain their meaning. Use [`fmt.overrides`](/guide/monorepo#format-overrides) for file- or package-specific options instead of adding `fmt` blocks to package configs.

`vp check` uses the workspace-root `fmt` block when it exists, including from a package directory. Package configs cannot replace those format settings in `vp check`.

An explicit `vp fmt -c <path>` or `vp fmt --config <path>` selects another config. Otherwise, Oxfmt discovers the nearest `vite.config.*` file with a `fmt` block. Supported extensions are `.js`, `.mjs`, `.ts`, `.cjs`, `.mts`, and `.cts`. Nested configs do not override settings for individual files.

For editors, disable nested formatter configs to prevent per-file overrides:

```json [.vscode/settings.json]
{
  "oxc.fmt.disableNestedConfig": true
}
```

For the upstream formatter behavior and configuration reference, see the [Oxfmt docs](https://oxc.rs/docs/guide/usage/formatter.html).

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {
    singleQuote: true,
  },
});
```

## Migrating from Prettier

Use `vp migrate` (or `vp migrate --full` on an existing Vite+ project) for a full Prettier migration: it runs `vp fmt --migrate=prettier`, deletes old Prettier config files, removes `prettier`, its plugins, and its shareable configs from `devDependencies`, and rewrites `package.json` scripts. It preserves Prettier when the config format is unsupported or a custom `fmt` block already exists.

Standalone `vp fmt --migrate=prettier` only converts the Prettier config and merges it into the `fmt` block in `vite.config.ts` (and skips conversion if a `fmt` block already exists). Verify that your settings were merged into `fmt` (merging them manually if skipped) before deleting the old Prettier config files, removing `prettier` dependencies, and rewriting `package.json` scripts.

When migrating manually or matching Prettier defaults, note two default differences:

- `printWidth` defaults to `100` in Oxfmt (Prettier defaults to `80`).
- `sortPackageJson` defaults to `true` in Oxfmt (Prettier defaults to `false`).

Oxfmt loads `.prettierignore` from the current working directory by default (unless `--ignore-path` is passed), so moving ignore entries into `fmt.ignorePatterns` in root `vite.config.ts` is recommended when running `vp fmt` from subdirectories and keeps all formatting configuration in one file. See [Prettier migration](/guide/migrate#prettier) for details.
