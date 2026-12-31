# migration_lintstagedrc_json

## `vp migrate -h`

migration help message

```
VITE+ - The Unified Toolchain for the Web

Usage: vp migrate [PATH] [OPTIONS]

Migrate existing toolchains to Vite+.

Arguments:
  [PATH]  Target directory to migrate (default: current directory)

Options:
  --agent <NAME>    Write coding agent instructions to AGENTS.md, CLAUDE.md, etc.
  --no-agent        Skip writing coding agent instructions
  --editor <NAME>   Write editor config files into the project
  --no-editor       Skip writing editor config files
  --hooks           Set up pre-commit hooks (default in non-interactive mode)
  --no-hooks        Skip pre-commit hooks setup
  --interactive     Enable interactive prompts
  --no-interactive  Run in non-interactive mode (skip prompts and use defaults)
  --full            Also run full setup (ESLint, Prettier, tsup, tsx, hooks, agent) when vite-plus is already in package.json; without --full, existing Vite+ projects run upgrade-only
  --strict          Exit nonzero if the migration report contains warnings (changes are kept)
  -h, --help        Show this help message

Environment:
  VP_GIT_HOOKS=0  Skip Git hooks setup

Before You Start:
  Run `vp migrate --no-interactive` before installing vite-plus.
  Use the same command to upgrade an existing Vite+ project.
  For full setup after installation, run `vp migrate --full --no-interactive`.
  Without global vp, run `npx --package=vite-plus vp migrate --no-interactive`.

Complete Migration:
  Replace standalone Vite, Vitest, Oxlint, and Oxfmt dependencies with vite-plus.
  Move .oxlintrc* and .oxfmtrc* into vite.config.ts, then delete them.
  Route dev, build, test, lint, and fmt scripts through vp.
  Read the local migration checklist and Vitest 5 guide before editing.
  Manual migration guide: https://viteplus.dev/guide/migrate
  Resolve Vitest 5 REVIEW items before finishing.

Jest:
  vp migrate does not convert Jest tests, config, or dependencies.
  Guide: https://viteplus.dev/guide/migrate-jest
  Declare custom matchers on Matchers<R, T>. Return R for sync matchers and Promise<void> for async matchers.

Examples:
  vp migrate                                                     # Migrate package (before adding vite-plus)
  vp migrate my-app                                              # Migrate a directory
  vp migrate --no-interactive                                    # Use defaults without prompts
  vp migrate --no-interactive --no-hooks --no-agent --no-editor  # Migrate tools only without adding hooks/agent/editor files
  vp migrate --full                                              # Full setup if vite-plus is in package.json
  npx --package=vite-plus vp migrate --no-interactive            # Run without global vp before adding vite-plus to package.json

Migration Prompt:
  Give this to a coding agent when you want it to drive the migration:

  Migrate this project to Vite+.
  Vite+ replaces the split tools for runtime management, package management,
  development, builds, tests, linting, formatting, and packaging.
  Run `vp help` and `vp help migrate` before you make changes.
  Run `vp migrate --no-interactive` in the workspace root.
  Make sure that the project uses Vite 7+ and Vitest 4+.

  After the migration, check imports, configuration, and package aliases.
  Then run `vp install`, `vp check`, `vp test`, and `vp build`.
  Report all required manual work in the migration summary.

Documentation: https://viteplus.dev/guide/migrate
```

## `vp migrate --no-interactive`

migration work with lintstagedrc.json

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
! Warnings:
  - .lintstagedrc.json found but "staged" already exists in vite.config.ts — please merge manually
```

## `vpt print-file .lintstagedrc.json`

check lintstagedrc.json (should be deleted after inlining)

```
{
  "*.js": "oxlint --fix"
}
```

## `vpt print-file package.json`

check package.json

```
{
  "name": "migration-lintstagedrc",
  "devDependencies": {
    "vite-plus": "catalog:"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vpt print-file pnpm-workspace.yaml`

check pnpm-workspace.yaml has overrides and catalog

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
```

## `vpt print-file vite.config.ts`

check staged config migrated to vite.config.ts

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  staged: {
    "*.@(js|ts|tsx|yml|yaml|md|json|html|toml)": [
      "vp fmt --staged",
      "eslint --fix"
    ],
    "*.@(js|ts|tsx)": [
      "vp lint --fix"
    ]
  },
});
```
