# Task Caching

Vite Task can automatically track dependencies and cache tasks run through `vp run`.

## Overview

When a task runs successfully (exit code 0), its terminal output (stdout/stderr) and all written files (output files) are saved. On the next run, Vite Task checks if anything changed:

1. **Arguments:** did the [additional arguments](/guide/run#additional-arguments) passed to the task change?
2. **Environment variables:** did any [fingerprinted env vars](/config/run#cache-env) change?
3. **Inputs:** did any input file that the command reads change?

When all checks match, Vite Task replays the cached terminal output, restores saved output files, and skips the command.

When a cache miss occurs, Vite Task tells you exactly why:

```
$ vp lint ○ cache miss: 'src/utils.ts' modified, executing
$ vp build ○ cache miss: env 'VITE_GREETING' changed, executing
$ vp test ○ cache miss: args changed, executing
```

## When Is Caching Enabled?

A command run by `vp run` is either a **task** defined in `vite.config.ts` or a **script** defined in `package.json`. Task names and script names cannot overlap. By default, **tasks are cached and scripts are not.**

There are three types of controls for task caching, in order:

### 1. Per-task `cache: false`

A task can set [`cache: false`](/config/run#cache) to opt out. This cannot be overridden by any other cache control flag.

### 2. CLI flags

`--no-cache` disables caching for every task and script in that run. `--cache` enables caching for both tasks and scripts, which is equivalent to setting [`run.cache: true`](/config/run#run-cache) for that invocation.

### 3. Workspace config

The [`run.cache`](/config/run#run-cache) option in your root `vite.config.ts` controls the default for each category:

| Setting         | Default | Effect                                  |
| --------------- | ------- | --------------------------------------- |
| `cache.tasks`   | `true`  | Cache tasks defined in `vite.config.ts` |
| `cache.scripts` | `false` | Cache `package.json` scripts            |

## Automatic Data Tracking

Vite Task uses [automatic data tracking](/guide/automatic-data-tracking) to learn what each task needs for caching so you don't have to configure it manually. Automatic data tracking has two tiers:

- **File system tracking:** Vite Task records file reads, missing-file probes, directory listings, and written output files for every task with cache enabled.
- **Cooperative tracking:** cache-reporting tools can report metadata that file system tracking cannot infer. For example, `vp build`, `vp pack`, and `vp test` support cooperative tracking.

Use [`cache.input`](/config/run#cache-input) or [`cache.output`](/config/run#cache-output) when a task needs manual tracking rules. `input` controls what invalidates the cache. `output` controls which files Vite Task restores on a cache hit.

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      input: [{ auto: true }, '!dist/**'],
      output: ['dist/**'],
    },
  },
}
```

## Environment Variables

When caching is enabled, tasks and `package.json` scripts run in a clean environment. Only a small set of common variables, such as `PATH`, `HOME`, and `CI`, are passed through. Other environment variables are neither visible to the task nor included in the cache fingerprint. Tasks and scripts with caching disabled, for example through `--no-cache`, receive the full environment.

To add an environment variable to the cache key, add it to [`cache.env`](/config/run#cache-env). Changing its value then invalidates the cache:

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'webpack --mode production',
    cache: {
      env: ['NODE_ENV'],
    },
  },
}
```

To pass a variable to the task **without** affecting cache behavior, use [`cache.untrackedEnv`](/config/run#cache-untrackedenv). This is useful for variables like `CI` or `GITHUB_ACTIONS` that should be available in the task, but do not affect caching behavior.

Values from `.env` files are not passed through either. In a project with a `.env.schema` file, `vp dev`, `vp build`, and `vp test` load the values themselves, and get the variables of the shell that the schema declares. For another command, use `varlock run --`, as in `varlock run -- node scripts/seed.ts`. See [Env Files](/guide/dotenv#using-env-files-in-tasks).

`package.json` scripts cannot set `cache.env` or `cache.untrackedEnv`. Tools that use [cooperative tracking](/guide/automatic-data-tracking#cooperative-tracking), such as `vp build` and `vp pack`, still track the variables that they report, so a cached `vp build` or `vp pack` script does not need a task. If the command in a cached script must inherit other variables directly, move the command from `package.json` to a [task](/config/run#run-tasks) with an explicit `command`. Task names and script names cannot overlap.

See [Run Config](/config/run#cache-env) for details on wildcard patterns and the full list of automatically passed-through variables.

## Cache Sharing

Vite Task's cache is content-based. If two tasks run the same command with the same inputs, they share the cache entry. This happens naturally when multiple tasks include a common step, either as standalone tasks or as parts of [compound commands](/guide/run#compound-commands):

```json [package.json]
{
  "scripts": {
    "check": "vp lint && vp build",
    "release": "vp lint && vp run deploy"
  }
}
```

```ts [vite.config.ts]
tasks: {
  deploy: {
    command: 'deploy-script',
    cache: false,
  },
}
```

With caching enabled, for example through `--cache` or [`run.cache.scripts: true`](/config/run#run-cache), running `check` first means the `vp lint` step in `release` is an instant cache hit, since both run the same command against the same files. The `deploy` task sets `cache: false`, so it runs every time.

## Caching Across CI Runs

Vite+ provides two experimental options for reusing `vp run` task results across CI runs:

|                      | [GitHub Actions Cache](/guide/github-actions-cache)                              | [Remote Caching](/guide/remote-caching)                                                 |
| -------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **How it transfers** | Saves and restores the whole `node_modules/.vite/task-cache` folder once per job | Fetches and uploads individual task entries on demand                                   |
| **Infrastructure**   | Built into GitHub Actions (`actions/cache`)                                      | Self-hosted Cloudflare Worker (Workers + D1 + R2) or custom HTTP server                 |
| **CI providers**     | GitHub Actions only                                                              | Any CI provider (zero-config OIDC on GitHub Actions; custom headers elsewhere)          |
| **Growth and scope** | Directory grows over time; subject to GitHub's 10 GB repo limit and branch rules | Per-entry retention, multi-entry history per key, and shared access across PRs/branches |

[GitHub Actions Cache](/guide/github-actions-cache) fits GitHub Actions workflows that do not want an external service, while [Remote Caching](/guide/remote-caching) fits larger caches, jobs that run a subset of tasks, or other CI providers. Sharing remote cache entries with developer machines is not supported yet (work in progress).

## Cache Commands

Use `vp cache clean` when you need to clear cached task results:

```bash
vp cache clean
```

The task cache is stored in `node_modules/.vite/task-cache` at the project root. `vp cache clean` deletes that cache directory.
