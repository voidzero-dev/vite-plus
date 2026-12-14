# Agent evals

Agent evals for Vite+. Each case is a small project, a user-style prompt, and a grader. A coding agent works on the project in an isolated sandbox. After it exits, the grader checks what it changed.

The first question: can a model that is not a frontier model, such as Claude Haiku, migrate a Vite + Oxlint + Oxfmt project to Vite+ without web search?

The design follows the [Next.js agent evals](https://github.com/vercel/next.js/tree/canary/evals): one folder per case with `PROMPT.md`, `EVAL.ts`, and a starting project, and two variants with the same prompt and grader.

## How it works

```
pnpm eval
  │
  ├─ vite-plus: pack the checkout build ─▶ local npm registry   (--vite-plus local)
  │             or the public registry                          (--vite-plus npm)
  │
  └─ for each case × variant × run:
       1. copy fixture/ to a temp sandbox, npm install, git commit, run the baseline commands
       2. check that the sandbox cannot read the grader or this repository
       3. Claude Agent SDK query()   model: claude-haiku-5-5, no WebSearch or WebFetch
       4. node --test cases/<case>/EVAL.ts   (after the agent has exited)
       5. results/<time>/<variant>/<case>/run-<n>/
```

## Isolation

The agent has full Bash access, so a separate folder is not enough. This repository contains the grader and the CLI snapshot tests, which show the exact `vp migrate` output. On macOS, the runner starts Claude Code inside a Seatbelt profile (`sandbox-exec`). Every command the agent starts inherits the profile.

| The agent can read and write           | The agent cannot read, list, or write      |
| -------------------------------------- | ------------------------------------------ |
| the sandbox project                    | `/Users`, including your home folder       |
| its own `$HOME`, `$TMPDIR`, `$VP_HOME` | this repository: `EVAL.ts`, snapshot tests |
| the Node.js that runs the eval         | the system temp folder and `/private/tmp`  |
| system tools such as git               |                                            |

The agent also gets a clean environment: no global `vp` on `PATH`, no shell profile, no user settings or `CLAUDE.md`, and no MCP servers. The grader runs its commands in the same profile. Other platforms are not supported yet; the runner refuses to start an agent without isolation.

## Variants

| Variant  | What the agent may do                                                              |
| -------- | ---------------------------------------------------------------------------------- |
| `tool`   | Run any local command, including `vp migrate`                                      |
| `manual` | `vp migrate` is blocked by a hook, so the agent must edit the configuration itself |

Both variants use the same prompt and grader. Each result records the `vp migrate` commands that the agent ran or tried.

## Running

1. Put an API key in `evals/.env.local` as `ANTHROPIC_API_KEY=...`, or export it. Variables in the environment win over the file.
2. For `--vite-plus local` (the default), run `pnpm build` first. The runner packs `packages/cli` and `packages/core`; it does not build them.
3. Run the eval:

```bash
pnpm eval                                          # every case, both variants, Claude Haiku
pnpm eval migrate-vite-oxlint-oxfmt --variant manual --runs 5
pnpm eval --model claude-opus-5-5                  # compare with a frontier model
pnpm eval --vite-plus npm                          # the published vite-plus, no build needed
pnpm eval --reference                              # grade `vp migrate` itself, no API calls
pnpm eval --dry                                    # set up each case and run its baseline only
```

Add `--keep` to keep each sandbox project for inspection. A trial is invalid when the agent or the setup breaks before the model can act; invalid trials are not graded.

## Running in GitHub Actions

[`agent-eval.yml`](../.github/workflows/agent-eval.yml) runs the evals on a macOS runner:

- for pull requests that change `evals/`: every case, both variants, one run, the published `vite-plus`
- on request: **Actions → Agent eval → Run workflow**, with the model, variant, runs, `vite-plus` source, and cases as inputs

The job reads the API key from the `VP_ANTHROPIC_API_KEY` repository secret. Pull requests from forks get no secrets, so the job skips them. The job summary shows the result table. The `agent-eval-results` artifact holds the transcripts and diffs; the runner replaces the key with `[REDACTED]` before the upload.

## Writing a case

Add a folder under `cases/`:

- `PROMPT.md`: what a user would type. Describe the goal, not the solution.
- `fixture/`: the starting project. It needs a `package.json`.
- `case.json`: a description, the `baseline` commands that must pass before the agent starts, and `timeoutMinutes`.
- `EVAL.ts`: `node:test` checks that use `lib/eval-utils.ts` to read files and run commands in the migrated project.

Prefer checks of behavior over checks of text. In `migrate-vite-oxlint-oxfmt`, probe files show whether `vp lint` and `vp fmt` still apply each rule, rule option, formatter option, and ignore pattern. Run `pnpm eval <case> --reference` to confirm that `vp migrate` passes every check.

## Results

Each trial writes `results/<time>/<variant>/<case>/run-<n>/`:

| File               | Content                                                     |
| ------------------ | ----------------------------------------------------------- |
| `result.json`      | pass or fail, each check, turns, cost, and `vp migrate` use |
| `transcript.jsonl` | every Agent SDK message                                     |
| `diff.patch`       | the agent's changes, without `package-lock.json`            |
| `checks.jsonl`     | one line for each grader check                              |
| `*.log`, `*.sb`    | setup, grader, and agent logs, and the Seatbelt profiles    |

`results/`, `.tarballs/`, and `.env.local` are ignored by git.
