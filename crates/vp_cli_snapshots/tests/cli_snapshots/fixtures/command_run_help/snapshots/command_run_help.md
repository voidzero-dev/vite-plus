# command_run_help

## `vp run --help`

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

Environment:
  VP_RUN_CONCURRENCY_LIMIT       Limit the number of concurrent tasks
  VP_RUN_BAIL                    Stop on the first failure (true or false)
  VP_REMOTE_CACHE                Set remote cache mode (off, read, read-write)
  VP_REMOTE_CACHE_URL            Set the remote cache endpoint URL
  VP_REMOTE_CACHE_HEADER_<NAME>  Set a cache request header (_ maps to -)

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

## `vp help run`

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

Environment:
  VP_RUN_CONCURRENCY_LIMIT       Limit the number of concurrent tasks
  VP_RUN_BAIL                    Stop on the first failure (true or false)
  VP_REMOTE_CACHE                Set remote cache mode (off, read, read-write)
  VP_REMOTE_CACHE_URL            Set the remote cache endpoint URL
  VP_REMOTE_CACHE_HEADER_<NAME>  Set a cache request header (_ maps to -)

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
