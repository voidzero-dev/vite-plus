# command_vp_alias

## `vp -h`

vp should show help same as vite

```
VITE+ - The Unified Toolchain for the Web

Usage: vp <COMMAND>

Core Commands:
  create         Create a new project from a template
  migrate        Migrate all tools to Vite+
  dev            Run the development server
  build          Build for production
  test           Run tests
  lint           Lint code
  fmt, format    Format code
  check          Run format, lint, and type checks
  pack           Build library
  run            Run tasks
  exec           Execute a command from local node_modules/.bin
  preview        Preview production build
  cache          Manage the task cache
  config         Configure hooks and agent integration
  hooks          Manage the Git hook dispatcher
  staged         Run linters on staged files
  dotenv         Validate and inspect project environment variables using .env.schema
  toolchain      Show Vite+ tool versions and relationships

Migration:
  Run `vp migrate --no-interactive` before installing vite-plus.
  Use the same command to upgrade an existing Vite+ project.
  For full setup after installation, run `vp migrate --full --no-interactive`.
  Migration covers dependencies, scripts, Vite/Vitest, Oxlint/Oxfmt, and configs.
  Manual migration guide: https://viteplus.dev/guide/migrate

Package Manager Commands:
  install    Install all dependencies, or add packages if package names are provided

Options:
  -C <DIR>    Run as if vp was started in <DIR> instead of the current working directory
  -h, --help  Print help

Documentation: https://viteplus.dev/guide/
```

## `vp run -h`

vp run should show help

```
VITE+ - The Unified Toolchain for the Web

Usage: vp run [OPTIONS] [TASK_SPECIFIER] [ADDITIONAL_ARGS]...

Run tasks.

Arguments:
  [TASK_SPECIFIER]      `packageName#taskName` or `taskName`. If omitted, shows the task selector
  [ADDITIONAL_ARGS]...  Additional arguments to pass to the task

Options:
  -r, --recursive          Select all packages in the workspace
  -t, --transitive         Select the current package and its transitive dependencies
  -w, --workspace-root     Select the workspace root package
  -F, --filter <FILTERS>   Match packages by name, directory, or glob pattern
  --fail-if-no-match       Exit with a non-zero status if a filter matches no packages
  --ignore-depends-on      Do not run dependencies specified in `dependsOn` fields
  --if-present             Exit successfully without running anything when no selected package has the task
  --no-bail                Keep running other tasks after a task fails; tasks that depend on it still do not run
  --bail                   Stop the run after the first task fails (default)
  -v, --verbose            Show the full detailed summary after execution; `-vv` also lists the inputs and outputs of each cached run
  --cache                  Run tasks and scripts with caching and a restricted environment
                           Use `cache.env` in `run.tasks` for extra variables that affect output
  --no-cache               Force caching off for all tasks and scripts
  --remote-cache <MODE>    Set remote cache mode: off, read, or read-write
  --log <MODE>             Set output mode: interleaved (default), labeled, or grouped
  --concurrency-limit <N>  Maximum number of tasks to run concurrently (default: 4)
  --parallel               Run tasks without dependency ordering; concurrency is unlimited unless `--concurrency-limit` is specified
  --dry-run                Show what the run would do and whether each command would hit the cache, without running anything
  --json                   Print JSON: every package and task without a task, or the run plan with `--dry-run`
  --last-details           Display the detailed summary of the last run
  -h, --help               Print help

Filter Patterns:
  --filter <pattern>        Select by package name (e.g. foo, @scope/*)
  --filter ./<dir>          Select packages under a directory
  --filter {<dir>}          Same as ./<dir>, but allows traversal suffixes
  --filter <pattern>...     Select package and its dependencies
  --filter ...<pattern>     Select package and its dependents
  --filter <pattern>^...    Select only the dependencies (exclude the package itself)
  --filter !<pattern>       Exclude packages matching the pattern

Documentation: https://viteplus.dev/guide/run
```
