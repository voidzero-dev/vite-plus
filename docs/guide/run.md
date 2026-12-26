# Run

`vp run` runs `package.json` scripts and tasks defined in `vite.config.ts`. It works like `pnpm run`, with caching, dependency ordering, and workspace-aware execution built in. The task runner is available from both the [global CLI](/guide/global-cli) and the [project-local CLI](/guide/local-cli).

::: tip
`vpr` is available as a standalone shorthand for `vp run`. All examples below work with both `vp run` and `vpr`.
:::

::: info
Vite Task parses simple commands and `&&` chains itself instead of passing them to a shell, so they behave the same on every platform. Other shell syntax, such as pipes or redirects, may behave differently across platforms.
:::

## Overview

Use `vp run` with existing `package.json` scripts:

```json [package.json]
{
  "scripts": {
    "build": "node compile-legacy-app.js",
    "test": "jest"
  }
}
```

`vp run build` executes the associated build script:

```
$ node compile-legacy-app.js

building legacy app for production...

✓ built in 69s
```

Use `vp run` without a task name to use the interactive task runner:

```
Select a task (↑/↓, Enter to run, type to search):

  › build: node compile-legacy-app.js
    test: jest
```

With [shell completion](/guide/env#shell-completion) enabled, press Tab after `vp run ` or `vpr ` to see script names from `package.json` and tasks that Vite+ can read from `run.tasks` without running project code.

Vite+ checks each task separately. If one command depends on a variable, other tasks with literal commands can still appear. To see the full list, including dynamically generated tasks, run `vp run` without a task name.

## Built-in Commands vs Scripts

`vp dev` is a built-in command. `vp run dev` is your `dev` script. Built-in commands cannot be overwritten, so adding a `dev` script does not change what `vp dev` does:

| Command                    | What it runs                                                              |
| -------------------------- | ------------------------------------------------------------------------- |
| `vp dev`                   | The built-in Vite dev server                                              |
| `vp run dev` / `vpr dev`   | The `dev` script in `package.json`, or a `dev` task in `vite.config.ts`   |
| `vp test`                  | The built-in Vitest command                                               |
| `vp run test` / `vpr test` | The `test` script in `package.json`, or a `test` task in `vite.config.ts` |

`build`, `preview`, `lint`, `fmt`, `check`, and `pack` work the same way.

If the project defines that script or task, run it with `vp run <name>`. For example, with a `"dev": "astro dev"` script, `vp run dev` starts Astro, while `vp dev` ignores the script and starts Vite.

## Passing Arguments

Put runner options **before** the task name and task arguments **after** it:

```bash
vp run --dry-run build    # Preview the build without running it
vp run test --runInBand   # Pass --runInBand to the Jest script above
```

Unlike [`vp create`](/guide/create#template-options), `vp run` does not need a `--` separator after the task name. If you write `vp run test -- --runInBand`, the script receives both `--` and `--runInBand`.

## Caching

`package.json` scripts are not cached by default. Use `--cache` to enable caching:

```bash
vp run --cache build
```

```
$ node compile-legacy-app.js
✓ built in 69s
```

::: info
Cached scripts run in a [restricted environment](/guide/cache#environment-variables), even on a cache miss. For example, `compile-legacy-app.js` won't see `MARKET` from your shell.

If `MARKET` affects the output, keep the `build` script and add a differently named task under [`run.tasks`](/config/run#run-tasks) in `vite.config.ts`:

```ts [vite.config.ts]
buildCached: {
  command: 'node compile-legacy-app.js',
  cache: { env: ['MARKET'] },
},
```

Run `vp run buildCached` instead. [`cache.env`](/config/run#cache-env) passes `MARKET` to the command and includes its value in the cache key.

For `vp build`, [cooperative tracking](/guide/automatic-data-tracking#cooperative-tracking) includes `VITE_*` variables in the cache key but doesn't make them available in `process.env`. List any `VITE_*` variables your Vite config or plugins read directly from `process.env` in the task's `cache.env`. For example, if your config reads `process.env.VITE_BASE_URL`, add `VITE_BASE_URL`. The same applies to `VITE_PACK_*` variables that your config reads for `vp pack`.
:::

If nothing changes, the output is replayed from the cache on the next run:

```
$ node compile-legacy-app.js ◉ cache hit, replaying
✓ built in 69s

---
vp run: cache hit, 69s saved.
```

If an input changes, the task runs again:

```
$ node compile-legacy-app.js ○ cache miss: 'legacy/index.js' modified, executing
```

## Task Definitions

Vite Task [automatically tracks](/guide/automatic-data-tracking) what each task needs for caching. You can define tasks directly in `vite.config.ts` to enable caching by default or control which files and environment variables affect cache behavior.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: 'vp build',
        dependsOn: ['lint'],
        cache: {
          env: ['NODE_ENV'],
        },
      },
      deploy: {
        command: 'deploy-script --prod',
        cache: false,
        dependsOn: ['build', 'test'],
      },
    },
  },
});
```

If you want to run an existing `package.json` script as-is, use `vp run <script>`. If you want task-level caching, dependencies, or environment/input controls, define a task with an explicit `command`. A task name can come from `vite.config.ts` or `package.json`, but not both.

::: info
Tasks defined in `vite.config.ts` are cached by default. `package.json` scripts are not. See [When Is Caching Enabled?](/guide/cache#when-is-caching-enabled) for the full resolution order.
:::

See [Run Config](/config/run) for the full `run` block reference.

## Task Dependencies

Use [`dependsOn`](/config/run#dependson) to run tasks in the right order. Running `vp run deploy` with the config above runs `build` and `test` first.

String task names in `dependsOn` reference tasks in the current or another package:

```ts [vite.config.ts]
dependsOn: [
  'build', // same package
  '@my/core#build', // another package
];
```

Use the object form when you need to reference all tasks with a given name from the current package's dependencies:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: 'vp test',
        dependsOn: [{ task: 'build', from: 'dependencies' }],
      },
    },
  },
});
```

In this example, `vp run test` checks the current package's `dependencies`. For each direct workspace dependency that defines `build`, Vite Task runs that dependency's `build` task before `test`.

Use an array when you need more than one dependency field:

```ts [vite.config.ts]
dependsOn: [{ task: 'build', from: ['dependencies', 'devDependencies'] }];
```

## Running in a Workspace

With no package-selection flags, `vp run` runs the task in the package in your current working directory:

```bash
cd packages/app
vp run build
```

You can also target a package explicitly from anywhere:

```bash
vp run @my/app#build
```

Workspace package ordering is based on the normal monorepo dependency graph declared in each package's `package.json`. In other words, when Vite+ talks about package dependencies, it means the regular `dependencies` relationships between workspace packages, not a separate task-runner-specific graph.

### Recursive (`-r`)

Run the task in every workspace package, in dependency order:

```bash
vp run -r build
```

That dependency order comes from the workspace packages referenced through `package.json` dependencies.

### Transitive (`-t`)

Run the task in one package and all of its dependencies:

```bash
vp run -t @my/app#build
```

If `@my/app` depends on `@my/utils`, which depends on `@my/core`, this runs all three in order. Vite+ resolves that chain from the normal workspace package dependencies declared in `package.json`.

### Filter (`--filter`)

Select packages by name, directory, or glob pattern. The syntax matches pnpm's `--filter`:

```bash
# By name
vp run --filter @my/app build

# By glob
vp run --filter "@my/*" build

# By directory
vp run --filter ./packages/app build

# Include dependencies
vp run --filter "@my/app..." build

# Include dependents
vp run --filter "...@my/core" build

# Exclude packages
vp run --filter "@my/*" --filter "!@my/utils" build
```

Multiple `--filter` flags are combined as a union. Exclusion filters are applied after all inclusions.

When a `--filter` matches no packages, Vite+ prints a warning and exits successfully. Pass `--fail-if-no-match` to abort the run when any filter matches nothing instead.

### Workspace Root (`-w`)

Explicitly run the task in the workspace root package:

```bash
vp run -w build
```

## Compound Commands

Commands joined with `&&` are split into independent sub-tasks, unless they also use other shell syntax. Each sub-task is cached separately when [caching is enabled](/guide/cache#when-is-caching-enabled). This works for both `vite.config.ts` tasks and `package.json` scripts:

```json [package.json]
{
  "scripts": {
    "check": "vp lint && vp build"
  }
}
```

Now, run `vp run --cache check`:

```
$ vp lint
Found 0 warnings and 0 errors.

$ vp build
✓ built in 28ms

---
vp run: 0/2 cache hit (0%), 2/2 successful.
```

Each sub-task has its own cache entry. For example, if a file used only by the build changes, such as `index.html`, only the build runs again the next time `vp run --cache check` is called:

```
$ vp lint ◉ cache hit, replaying
$ vp build ○ cache miss: 'index.html' modified, executing
✓ built in 30ms

---
vp run: 1/2 cache hit (50%), 2/2 successful, 120ms saved.
```

### Environment Variable Prefixes

Environment variable prefixes such as `FOO=bar command` work on every platform, without extra tools like `cross-env`:

```json [package.json]
{
  "scripts": {
    "build": "NODE_ENV=production node build.js"
  }
}
```

A prefix applies only to the command it directly precedes. In `FOO=1 a && b`, `FOO` is set for `a` but not for `b`.

::: warning
Prefixes may not work on every platform when the command also uses other shell syntax.
:::

### Nested `vp run`

When a command contains `vp run`, Vite Task inlines it as separate tasks instead of spawning a nested process. Each sub-task is cached independently and output stays flat:

```json [package.json]
{
  "scripts": {
    "ci": "vp run lint && vp run test && vp run build"
  }
}
```

Running `vp run ci` expands into three tasks:

```mermaid
graph LR
  lint --> test --> build
```

Flags also work inside nested scripts. For example, `vp run -r build` inside a script expands into individual build tasks for every package.

::: info
A common monorepo pattern is a root script that runs a task recursively:

```json [package.json (root) ~vscode-icons:file-type-node~]
{
  "scripts": {
    "build": "vp run -r build"
  }
}
```

This creates a potential recursion: root's `build` -> `vp run -r build` -> includes root's `build` -> ...

Vite Task detects this and prunes the self-reference automatically, so other packages build normally.
:::

## Execution Summary

Use `-v` to show a detailed execution summary:

```bash
vp run -r -v build
```

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    Vite+ Task Runner • Execution Summary
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Statistics:   3 tasks • 3 cache hits • 0 cache misses
Performance:  100% cache hit rate, 468ms saved in total

Task Details:
────────────────────────────────────────────────
  [1] @my/core#build: ~/packages/core$ vp build ✓
      → Cache hit - output replayed - 200ms saved
  ·······················································
  [2] @my/utils#build: ~/packages/utils$ vp build ✓
      → Cache hit - output replayed - 150ms saved
  ·······················································
  [3] @my/app#build: ~/packages/app$ vp build ✓
      → Cache hit - output replayed - 118ms saved
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

When a task misses the cache, the summary lists every change that caused the miss. Use `-vv` (or `--verbose --verbose`) to also list each cached run's unchanged inputs, under `Unchanged:`, and the files a cache hit restores, under `Outputs:`. If a run hits the cache when you expected a miss, `-vv` shows whether the file you edited is an input at all.

Use `--last-details` to show the summary from the last run without running tasks again:

```bash
vp run --last-details
```

## Dry Runs And JSON Output

`--dry-run` shows what a run would do without running anything. It prints each command with its cache status, then the summary. Vite Task checks the cache as a real run would, but writes nothing:

```bash
vp run --dry-run -r build
```

`--json` prints JSON instead of text, for scripts and agents:

- `vp run --json`, with no task or other flags, prints every package and task in the workspace, with each task's `dependsOn` resolved and its `source`: `config` for a task in `run.tasks`, or `script` for a `package.json` script. It runs nothing. See the [task graph schema](https://github.com/voidzero-dev/vite-task/blob/e551e4071492ff8558eed5aa3e86c9b61c64a0dc/crates/vt/schemas/task-graph.json).
- `vp run --dry-run --json build` prints the plan for a run: each task it would run, the tasks each one waits for, each step's command, and whether each step would hit the cache. With a task, `--json` only works together with `--dry-run`. See the [run plan schema](https://github.com/voidzero-dev/vite-task/blob/e551e4071492ff8558eed5aa3e86c9b61c64a0dc/crates/vt/schemas/run-plan.json).

Add `-v` or `-vv` for more detail:

- On its own, `--dry-run` shows the first change it finds behind each miss. With `-v`, the summary lists every change.
- `-vv` with `--dry-run --json` adds each step's `baseline.fingerprint` and `baseline.outputs`: the inputs its cached run recorded, and the outputs a hit would restore.

Put these flags before the task name. Anything after the task name is passed to the task.

## Inspect Tasks In DevTools

[Vite DevTools](https://devtools.vite.dev/vite-task/) shows the task graph, the run plan of each task, and the reason for each cache miss. It builds the plan with `vp run --dry-run --json`, so you do not need a Vite dev server.

Install the DevTools packages in your project:

```bash
vp add -D @vitejs/devtools @vitejs/devtools-vite-task
```

Then start DevTools:

```bash
vp exec vite-devtools
```

```
⬢ Vite DevTools started at http://localhost:9999
```

Open the URL and select **Vite Task** in the dock.

::: tip
Add [`@vitejs/devtools-oxc`](https://devtools.vite.dev/oxc/) to inspect `vp lint` and `vp fmt` results in the same DevTools.
:::

::: info
Install the packages as dependencies of your project. DevTools loads integrations from the project's `node_modules` and runs the project's local `vp`, so `vp dlx` cannot find `@vitejs/devtools-vite-task`. Use the same version for all `@vitejs/devtools*` packages.
:::

## Concurrency

By default, up to 4 tasks run at the same time. Use `--concurrency-limit` to change this:

```bash
# Run up to 8 tasks at once
vp run -r --concurrency-limit 8 build

# Run tasks one at a time
vp run -r --concurrency-limit 1 build
```

The limit can also be set via the `VP_RUN_CONCURRENCY_LIMIT` environment variable. The `--concurrency-limit` flag takes priority over the environment variable.

### Parallel Mode

Use `--parallel` to ignore task dependencies and run all tasks at once with unlimited concurrency:

```bash
vp run -r --parallel dev
```

This is useful when tasks are independent and you want maximum throughput. You can combine `--parallel` with `--concurrency-limit` to run tasks without dependency ordering but still cap the number of concurrent tasks:

```bash
vp run -r --parallel --concurrency-limit 4 dev
```

## Failures

By default, a failing task stops the run: `vp run` kills the tasks that are still running and starts no new ones. Pass `--no-bail` to keep running the other tasks instead:

```bash
vp run -r --no-bail test
```

With `--no-bail`, tasks that depend on a failed task don't run, tasks that succeed are cached, and `vp run` still exits with a non-zero status once the other tasks finish.

To keep running after failures without the flag, set `VP_RUN_BAIL=false` or [`run.bail: false`](/config/run#run-bail) in the workspace root's `vite.config.ts`. Pass `--bail` to stop at the first failure again. The flags take priority over `VP_RUN_BAIL`, which takes priority over `run.bail`.

## Additional Arguments

Arguments after the task name are passed through to the task command:

```bash
vp run test --reporter verbose
```
