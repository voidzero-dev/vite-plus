# Agent evals

Agent evals for Vite+. Each case is a small project, a user-style prompt, and a grader. A coding agent works on the project in an isolated sandbox. After it exits, the grader checks what it changed.

The first question: can a model that is not a frontier model, such as Claude Haiku, migrate a Vite + Oxlint + Oxfmt project to Vite+ without web search?

The design follows the [Next.js agent evals](https://github.com/vercel/next.js/tree/canary/evals): one folder per case with `PROMPT.md`, `EVAL.ts`, and a starting project, and two variants with the same prompt and grader.

## How it works

```
pnpm eval
  │
  ├─ local npm registry on 127.0.0.1 ─▶ serves the packed checkout build   (--vite-plus local)
  │                                    forwards everything else to npm    (both modes)
  │
  └─ for each case × variant × run:
       1. copy fixture/ to a temp sandbox, git init, npm install, run the baseline commands, git commit --no-verify
       2. check the sandbox: no grader, no repository, no network, read-only Node.js
       3. start an API gateway on 127.0.0.1 ─▶ api.anthropic.com
       4. Claude Agent SDK query()   model: claude-haiku-5-5, no WebSearch, WebFetch, or Skill
       5. kill what the agent left running
       6. node --test cases/<case>/EVAL.ts   (after the agent has exited)
       7. results/<time>/<variant>/<case>/run-<n>/
```

## Isolation

The agent has full Bash access, so a separate folder is not enough. This repository contains the grader and the CLI snapshot tests, which show the exact `vp migrate` output. On macOS, the runner starts Claude Code inside a Seatbelt profile (`sandbox-exec`). Every command the agent starts inherits the profile.

| The agent can                                              | The agent cannot                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| read and write the sandbox project                         | read, list, or write `/Users`, including your home folder   |
| read and write its own `$HOME`, `$TMPDIR`, `$VP_HOME`      | read, list, or write this repository: `EVAL.ts`, snapshots  |
| read the Node.js that runs the eval                        | read, list, or write the system temp folder, `/private/tmp` |
| use npm: `npm view`, `npm search`, `npm install`, `npx`    | write anywhere outside the sandbox, such as `/opt/homebrew` |
| reach loopback, where the npm registry and API gateway run | reach any other address, or resolve host names              |
| start and stop its own processes                           | signal other processes, or open apps and send Apple events  |

The sandbox reaches the network only on loopback:

- Package-manager requests go to the local npm registry, which rewrites `dist.tarball` URLs to loopback. With `--isolated-cache`, the registry only downloads from its configured HTTPS origin, including after a redirect. It removes the temporary cache on shutdown and keeps it outside `evals/results/`. `npm install -g` installs into the sandbox. Note that local `vp` (`node_modules/.bin/vp`) never downloads a package manager on its own when `pnpm`, `yarn`, or `bun` is not on `PATH` — fixtures that use a non-npm package manager must put that package manager on `PATH` (for example via `npm install -g pnpm@<version>` in `baseline`) and pass `npm install` in setup.
- API requests go to a gateway in the runner. The agent gets a placeholder key; the gateway adds the real key. It refuses requests for any model other than the one under test, requests with server-side `web_search`, `web_fetch`, or `advisor` tools, requests with `mcp_servers` or `fallbacks`, and other API paths. Each request is logged to `gateway.jsonl`. If the API rejects the key (401 or 403), the trial stops at once and is invalid. Request bodies over 32 MiB, or over 64 MiB after decompression, get HTTP 413.

The agent also gets a clean environment: no global `vp` on `PATH`, no shell profile, no user settings or `CLAUDE.md`, and no MCP servers. Processes it leaves running are killed before grading. The grader runs its commands in the same profile, and its own file reads and writes refuse symlinks that lead out of the project. Other platforms are not supported yet; the runner refuses to start an agent without isolation.

Known limits. None of them showed up in a transcript so far:

- Seatbelt does not stop the agent from reading the command line and start-up environment of your other processes (`sysctl` `KERN_PROCARGS2`), including the runner's API key. The key is no use inside the sandbox, because the gateway accepts only its per-run token, and the runner redacts the key from the results. Do not run the eval on a machine with a proxy on loopback: the agent could reach the internet through it. CI runners have none.
- The runner finds leftover processes by a working directory or program inside the sandbox. A process that leaves its session (`setsid`), changes to `/`, and runs a system program can outlive the trial, still inside the profile.
- In `manual`, the migrator block matches the `vite-plus/dist/migration/` path only. An agent that renames `dist/` or unpacks the vite-plus tarball under another path can still run the migrator.

## Variants

| Variant  | What the agent may do                                                    |
| -------- | ------------------------------------------------------------------------ |
| `tool`   | Run any local command, including `vp migrate`                            |
| `manual` | `vp migrate` is blocked, so the agent must edit the configuration itself |

In `manual`, a hook denies Bash commands that run `vp migrate` (including `vp migrate --help` and wrapped invocations such as `npx vp migrate`, `npx --package=vite-plus -c "vp migrate"`, or `sh -c "vp migrate"`), and the sandbox profile makes the files in `vite-plus/dist/migration/` unreadable. That second rule also stops indirect runs, such as an npm script or a shell script that calls `vp migrate`; the agent then gets an error that says `vp migrate` is not available. The hook parses simple command positions, so text that merely mentions `vp migrate` (`grep -rn "vp migrate" ...`, `git commit -m "chore: migrate"`, `rg vp migrate`) and unrelated commands such as `vp run migrate` or `npm run migrate` are not denied. Reading bundled Markdown docs (`cat node_modules/vite-plus/docs/guide/migrate.md`) stays allowed. `vp lint`, `fmt`, `test`, `build`, and `dev` do not load `dist/migration/`. The folder can still be listed, so `rm -rf node_modules`, `npm ci`, and `npm install` work as in `tool`.

Both variants use the same prompt and grader. Each result records the `vp migrate` commands that the agent ran or tried, and what blocked them.

## Running

1. Put an API key in `evals/.env.local` as `ANTHROPIC_API_KEY=...`, or export it. Variables in the environment win over the file. `ANTHROPIC_BASE_URL`, when set, is where the gateway forwards to.
2. For `--vite-plus local` (the default), run `pnpm build` first. The runner packs `packages/cli` and `packages/core`; it does not build them.
3. Run the eval:

```bash
pnpm eval                                          # every case, both variants, Claude Haiku
pnpm eval --concurrency 2                          # run 2 trials in parallel
pnpm eval migrate-vite-oxlint-oxfmt --variant manual --runs 5
pnpm eval --model claude-opus-5-5                  # compare with a frontier model
pnpm eval --vite-plus npm                          # the published vite-plus, no build needed
pnpm eval --reference                              # grade `vp migrate` itself, no API calls
pnpm eval --dry                                    # set up each case and run its baseline only
```

Add `--keep` to keep each sandbox project for inspection. A trial is invalid when the setup, Claude Code, or the API breaks before the model can act (for example, an API error or a rejected key); invalid trials are not graded.

## Running in GitHub Actions

[`agent-eval.yml`](../.github/workflows/agent-eval.yml) runs the evals on GitHub-hosted `macos-latest` runners:

- for pull requests that change `evals/` or the workflow, every case runs once in each variant against the packed checkout
- on request: **Actions → Agent eval → Run workflow**, with the model, variant, runs, `vite-plus` source, and cases as inputs

One prepare job splits every selected case into two balanced groups and, for local builds, packs Vite+ once. Each group job downloads that artifact and runs two trials at once, so both halves of the eval suite proceed in parallel without rebuilding or repacking the checkout. `node evals/run.ts --pack-only` provides the same packing path for local use; consumers use `--skip-pack`.

Each job reads the API key from the `VP_ANTHROPIC_API_KEY` repository secret. Pull requests from forks get no secrets, so the jobs skip them. Each job summary shows its result table. The `agent-eval-results-group-<n>` artifacts hold transcripts and diffs; the runner replaces the key with `[REDACTED]` before the upload.

## Writing a case

Add a folder under `cases/`:

- `PROMPT.md`: what a user would type. Describe the goal, not the solution.
- `fixture/`: the starting project. It needs a `package.json`.
- `case.json`: a description, the `baseline` commands that must pass before the agent starts, `timeoutMinutes`, and optional `reference: false` when plain `vp migrate --no-interactive` requires manual follow-up steps. `pnpm eval --reference` (without explicit case names) skips `reference: false` cases; naming a case explicitly runs it anyway to inspect how many checks `vp migrate` alone passes. In reference mode a non-zero `vp migrate` exit code always marks the trial failed, even if the grader passes.
- `EVAL.ts`: `node:test` checks that use `lib/eval-utils.ts` to read files and run commands in the migrated project.

Prefer checks of behavior over checks of text. In `migrate-vite-oxlint-oxfmt`, probe files show whether `vp lint` and `vp fmt` still apply each rule at its severity, each rule option and category, each formatter option, and each ignore pattern. Each lint probe breaks one rule only, so one rule cannot pass for another. Run `pnpm eval <case> --reference` to confirm that `vp migrate` passes every check.

Other traps learned from `migrate-vitest-v5` and `migrate-jest`:

- npm can hoist Vite+'s copy of `vitest` into the project's `node_modules`. Check that test APIs come from `vite-plus/test`. Check matcher declarations too. A file that targets `declare module 'vitest'` needs a direct, installed `vitest` dependency pinned to the bundled version. Without it, both the import and the augmentation must use `vite-plus/test`.
- For `migrate-vitest-v5`, check that `typecheck` runs through Vite+ and reports `TS2322` for the probe file. Valid commands include `vp exec tsc --noEmit`, `vp check --no-fmt --no-lint`, and `vp lint --type-aware --type-check`. The lint options can also come from `vite.config.ts`.
- Vitest 5 writes `--reporter=json` to `.vitest/json/output.json` by default; pass `--outputFile=node_modules/.eval-report.json` (inside `node_modules/` so `vp lint` and `vp fmt` never flag it) and remove it in `finally`.
- For type-level checks (`@ts-expect-error`, return-type checks such as `expectTypeOf(r).toEqualTypeOf<void>()`), write probe files as `.ts` files under `src/` (included by `tsconfig.json`), never `.d.ts` files, because `skipLibCheck: true` skips `.d.ts` files — and `skipLibCheck: true` is a valid remedy for jest-dom/vitest `.d.ts` generic conflicts. Accept either `declare module 'vitest'` (with a matching `vitest` devDependency) or `declare module 'vite-plus/test'` for custom matcher augmentations.
- Running non-interactive `vp migrate` sets up git hooks (`prepare: "(vp config || echo skipped)"`) and may write `AGENTS.md`. Do not assert "only these files exist" or require `AGENTS.md` to be absent.
- `vitest.config.*` takes precedence over `vite.config.ts` in Vitest. If `test` config must live in `vite.config.ts`, check that `vitest.config.*` is removed rather than relying on `loadViteConfig()` alone.
- In non-migration cases `tool` and `manual` behave identically (only `vp migrate` is blocked in `manual`). Note also that Claude Code under `settingSources: []` loads neither `AGENTS.md` nor `CLAUDE.md` from the project root automatically; agents only see those files if they choose to read them.

Current cases:

- `migrate-vite-oxlint-oxfmt`: Vite + Oxlint + Oxfmt → `lint`/`fmt` blocks (`reference: true`).
- `migrate-eslint-prettier`: ESLint v10 flat config + Prettier → `lint`/`fmt` blocks (`reference: true`).
- `migrate-tsup-tsx-library`: tsup dual ESM/CJS library + tsx scripts → `vp pack` + `vpx` (`reference: false`).
- `migrate-husky-lint-staged`: Husky + lint-staged → `.vite-hooks/` + `vp staged` (`reference: false`).
- `migrate-vitest-v5`: Vite 7 + Vitest 4 with V8 coverage, `@testing-library/jest-dom`, and custom matcher augmentations → Vite+ (Vitest 5). `vp migrate` upgrades to Vitest 5 and exits `0` with `REVIEW` items, leaving unawaited `.resolves` assertions failing at runtime, `Assertion<T>` generic declarations conflicting with jest-dom types, and scripts/config cleanup to finish (`reference: false`).
- `migrate-jest`: Jest 30 + ts-jest + jsdom + `@testing-library/jest-dom` + custom `jest.Matchers` types, `moduleNameMapper` (`@/` alias and `.svg` mock), and `setupFiles`/`setupFilesAfterEnv` → Vite+ `vp test`. `vp migrate` only warns about Jest and leaves Jest tests and packages in place; the agent must port test config, `jest.*` → `vi` calls, matcher type declarations, setup imports (`@testing-library/jest-dom/vitest`), and remove Jest packages (`reference: false`).

### Negative case for Jest setup imports

Start with a passing `migrate-jest` trial saved with `--keep`. Use a project with no direct `vitest` dependency and a matcher declaration that augments `vite-plus/test`. In the saved project's `test/setup-tests.ts`, change only the source of `expect`.

```diff
 import '@testing-library/jest-dom/vitest'
-import { expect } from 'vite-plus/test'
+import { expect } from 'vitest'
```

From the repository root, replace `<time>` with the trial timestamp and rerun the import check.

```bash
trial="$PWD/evals/results/<time>/manual/migrate-jest/run-1"
EVAL_PROJECT_DIR="$(node -p 'require(process.argv[1]).project' "$trial/result.json")" \
  EVAL_SANDBOX_PROFILE="$trial/commands.sb" \
  EVAL_COMMAND_ENV='{"PATH":"/usr/bin:/bin"}' \
  node --test --test-name-pattern='^tests import' evals/cases/migrate-jest/EVAL.ts
```

The check must report `test/setup-tests.ts imports 'vitest'` even when npm hoists Vitest and `npm test` passes. Restore the original import and verify that the check passes.

Repeat with the file moved to `./setup.ts` at the project root. Update its path in `test.setupFiles` and the TypeScript `include` list. The same import must fail at either location, and the check must report the file only once.

## Results

Each trial writes `results/<time>/<variant>/<case>/run-<n>/`:

| File               | Content                                                     |
| ------------------ | ----------------------------------------------------------- |
| `result.json`      | pass or fail, each check, turns, cost, and `vp migrate` use |
| `transcript.jsonl` | every Agent SDK message                                     |
| `diff.patch`       | the agent's changes, without `package-lock.json`            |
| `checks.jsonl`     | one line for each grader check                              |
| `gateway.jsonl`    | one line for each API request: path, model, status, refusal |
| `*.log`, `*.sb`    | setup, grader, and agent logs, and the Seatbelt profiles    |

`results/`, `.tarballs/`, and `.env.local` are ignored by git.
