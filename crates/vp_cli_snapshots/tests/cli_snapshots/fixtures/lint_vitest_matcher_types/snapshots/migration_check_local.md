# migration_check_local

## `vp migrate --help`

migrate help links to the bundled Jest guide and matcher contract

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
  --full            Also run full setup (ESLint, Prettier, tsup, tsx, varlock, hooks, agent) when vite-plus is already in package.json; without --full, existing Vite+ projects run upgrade-only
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
