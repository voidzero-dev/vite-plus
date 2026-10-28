# Run Config

You can configure Vite Task under the `run` field in `vite.config.ts`. Check out [`vp run`](/guide/run) to learn more about running scripts and tasks with Vite+.

`vp run` reads the `run` settings you export, including settings returned by an async config function. Vite plugin hooks cannot add or change tasks. If a plugin defines your tasks, move them to `run.tasks`.

<!-- prettier-ignore -->
```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  run: {
    enablePrePostScripts: true,
    cache: {/* ... */},
    tasks: {/* ... */},
  },
});
```

## `run.enablePrePostScripts`

- **Type:** `boolean`
- **Default:** `true`

Whether to automatically run `preX`/`postX` package.json scripts as lifecycle hooks when script `X` is executed.

When enabled (the default), running a script like `test` will automatically run `pretest` before it and `posttest` after it, if they exist in `package.json`.

```ts [vite.config.ts]
export default defineConfig({
  run: {
    enablePrePostScripts: false, // Disable pre/post lifecycle hooks
  },
});
```

::: warning
This option can only be set in the workspace root's `vite.config.ts`. Setting it in a package's config will result in an error.
:::

## `run.bail`

- **Type:** `boolean`
- **Default:** `true`

Whether a failing task stops the run. When enabled (the default), `vp run` kills the tasks that are still running and starts no new ones after a task fails.

Set it to `false` to keep running the other tasks, as [`vp run --no-bail`](/guide/run#failures) does. Tasks that depend on a failed task still don't run, and the run still exits with a non-zero status.

```ts [vite.config.ts]
export default defineConfig({
  run: {
    bail: false, // Keep running other tasks after a task fails
  },
});
```

`--bail`, `--no-bail`, and the `VP_RUN_BAIL` environment variable override this option.

::: warning
This option can only be set in the workspace root's `vite.config.ts`. Setting it in a package's config will result in an error.
:::

## `run.cache`

- **Type:** `boolean | { scripts?: boolean, tasks?: boolean, remote?: { url?: string, headers?: Record<string, string | undefined> } }`
- **Default:** `{ scripts: false, tasks: true }`

Controls whether task results are cached and replayed on subsequent runs.

```ts [vite.config.ts]
export default defineConfig({
  run: {
    cache: {
      scripts: true, // Cache package.json scripts (default: false)
      tasks: true, // Cache task definitions (default: true)
      remote: {
        url: 'https://cache.example.com/projects/my-app',
      },
    },
  },
});
```

`cache: true` enables both task and script caching, `cache: false` disables both.

Cached `package.json` scripts use the default cache settings. Scripts cannot set `cache.env` or `cache.untrackedEnv`, so the command inherits only the [default untracked environment variables](#cache-untrackedenv). Tools that use [cooperative tracking](/guide/automatic-data-tracking#cooperative-tracking) still track the variables that they report. For example, a cached `vp build` script tracks `VITE_*` and `NODE_ENV`, and a cached `vp pack` script tracks its [env prefixes](/config/pack#environment-variables), so both can stay in `package.json`. If the command must inherit other variables directly, move the command from `package.json` to a [task](#run-tasks) with an explicit `command`.

::: warning
Do not cache `package.json` scripts that have side effects, such as `publish` or `deploy`. On a cache hit, Vite Task skips the command and replays its terminal output. Run these scripts with `vp run --no-cache <script>`, or define them as tasks with [`cache: false`](#cache).
:::

::: warning
This option can only be set in the workspace root's `vite.config.ts`. Setting it in a package's config will result in an error.
:::

### `run.cache.remote`

- **Type:** `{ url?: string, headers?: Record<string, string | undefined> }`

::: warning Experimental
Remote caching is experimental and currently intended for sharing task outputs across CI runs (sharing with developer machines is not supported yet). Configuration options, runtime behavior, and HTTP APIs are subject to change.
:::

Configures [remote caching](/guide/remote-caching) so `vp run` can share cached task outputs across CI runs.

When a remote endpoint is configured (via `run.cache.remote.url` or `VP_REMOTE_CACHE_URL`), `vp run` defaults to `read` mode (downloads cache hits without uploading). Enable uploads in trusted CI with `VP_REMOTE_CACHE=read-write` or `--remote-cache read-write`, or disable remote caching with `off`. Remote cache errors are non-fatal; inspect details with `vp run --last-details`.

```ts [vite.config.ts]
export default defineConfig({
  run: {
    cache: {
      remote: {
        url: 'https://cache.example.com/projects/my-app',
        headers: {
          'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID,
          'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET,
        },
      },
    },
  },
});
```

### `run.cache.remote.url`

- **Type:** `string`

HTTP or HTTPS namespace endpoint for the remote cache (for example, `https://cache.example.com/projects/my-app`).

Optional if `VP_REMOTE_CACHE_URL` is set in the environment. When both are set, `VP_REMOTE_CACHE_URL` overrides `run.cache.remote.url`.

### `run.cache.remote.headers`

- **Type:** `Record<string, string | undefined>`

Extra HTTP headers sent on all remote cache requests (both reads and writes). Entries with `undefined` values are omitted, while empty strings (`''`) are preserved.

Never hardcode secrets in `vite.config.ts`. For credentials, either pass `VP_REMOTE_CACHE_HEADER_<NAME>` environment variables directly, or read `process.env` in `vite.config.ts` (unset variables evaluate to `undefined` and are automatically omitted):

```ts [vite.config.ts]
headers: {
  'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID,
  'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET,
  Authorization: process.env.REMOTE_CACHE_TOKEN
    ? `Bearer ${process.env.REMOTE_CACHE_TOKEN}`
    : undefined,
}
```

Headers can also be set or overridden via `VP_REMOTE_CACHE_HEADER_<NAME>` environment variables, where underscores map to hyphens (for example, `VP_REMOTE_CACHE_HEADER_CF_ACCESS_CLIENT_ID` sends `CF-Access-Client-Id`). Environment headers override matching entries in `run.cache.remote.headers`.

Setting an `Authorization` header disables automatic GitHub Actions OIDC authentication. Setting HTTP transport or framing headers (such as `Host`, `Content-Type`, `Content-Length`, or `Transfer-Encoding`) fails with a configuration error because they are managed by the HTTP client.

## `run.tasks`

- **Type:** `Record<string, Task | string | string[]>`

Defines tasks that can be run with `vp run <task>`.

As a shorthand, a task value can be a command string or an array of command strings directly:

```ts [vite.config.ts]
tasks: {
  build: 'vp build',
  check: ['vp lint', 'vp build'],
}
```

These are equivalent to setting only `command` on a task config:

```ts [vite.config.ts]
tasks: {
  build: { command: 'vp build' },
  check: { command: ['vp lint', 'vp build'] },
}
```

Use the object form when a task needs other fields like `cache`, `dependsOn`, or `cwd`.

### `command`

- **Type:** `string | string[]`

Defines the command to run for the task.

::: info
Vite Task parses simple commands and `&&` chains itself instead of passing them to a shell, so they behave the same on every platform. Other shell syntax, such as pipes or redirects, may behave differently across platforms.
:::

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'vp build',
  },
}
```

An array runs each entry as its own command, sequentially, equivalent to joining them with `&&`. It is **not** a way to split one command into argv tokens — `['vp', 'build']` would try to run a command called `vp` with no arguments, then a command called `build`, instead of `vp build`.

```ts [vite.config.ts]
tasks: {
  check: {
    // Two commands, run in order
    command: ['vp lint', 'vp build'],
  },
  bad: {
    // Wrong: this is NOT `vp build`; it is `vp` followed by `build`
    command: ['vp', 'build'],
  },
}
```

Each task defined in `vite.config.ts` must include its own `command`. You cannot define a task in both `vite.config.ts` and `package.json` with the same task name.

Array entries, and `&&` chains without other shell syntax, are automatically split into independently cached sub-tasks. See [Compound Commands](/guide/run#compound-commands).

### `dependsOn`

- **Type:** `Array<string | { task: string, from: DependsOnFrom }>`
- **Default:** `[]`

`from` accepts the dependency types `"dependencies"`, `"devDependencies"`, `"peerDependencies"`, or an array of those values, such as `["dependencies", "devDependencies"]`.

Tasks that must complete successfully before this one starts.

```ts [vite.config.ts]
tasks: {
  deploy: {
    command: 'deploy-script --prod',
    dependsOn: ['build', 'test'],
  },
}
```

Dependencies can reference tasks in other packages using the `package#task` format:

```ts [vite.config.ts]
dependsOn: ['@my/core#build', '@my/utils#lint'];
```

Use the object form `{ task: string, from: DependsOnFrom }` to reference tasks from all dependencies:

```ts [vite.config.ts]
tasks: {
  test: {
    command: 'vp test',
    dependsOn: [{ task: 'build', from: ['dependencies', 'devDependencies'] }],
  },
}
```

For the example above, Vite Task reads the declaring package's direct `dependencies` and `devDependencies`, and runs the `build` task in each dependency that defines one. Packages without `build` are skipped.

See [Task Dependencies](/guide/run#task-dependencies) for details on how explicit and topological dependencies interact.

### `cache`

- **Type:** `boolean | { env?: string[], untrackedEnv?: string[], input?: Array<...>, output?: Array<...>, remote?: boolean }`
- **Default:** `true`

Whether and how to cache this task. Caching is enabled with default settings when `cache` is omitted, `true`, or `{}`.

Use an object to configure how the task is cached with [`cache.env`](#cache-env), [`cache.untrackedEnv`](#cache-untrackedenv), [`cache.input`](#cache-input), [`cache.output`](#cache-output), and [`cache.remote`](#cache-remote):

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      env: ['NODE_ENV'],
      input: [{ auto: true }, '!dist/**'],
    },
  },
}
```

Set `cache` to `false` for tasks that should never be cached, like dev servers:

```ts [vite.config.ts]
tasks: {
  dev: {
    command: 'vp dev',
    cache: false,
  },
}
```

### `cache.env`

- **Type:** `string[]`
- **Default:** `[]`

Environment variables included in the cache fingerprint. When any listed variable's value changes, the cache is invalidated.

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      env: ['NODE_ENV'],
    },
  },
}
```

Wildcard patterns and `!` exclusion patterns are supported: `VITE_*` matches all variables starting with `VITE_`, and `!VITE_SECRET` excludes the `VITE_SECRET` variable from the match.

For `vp build`, Vite reports Vite environment variables through [automatic tracking](/guide/automatic-data-tracking#cooperative-tracking). Do not add `VITE_*` or `NODE_ENV` here for a standard Vite build unless your project has extra build behavior Vite cannot report. `vp pack` reports the variables that match its [env prefixes](/config/pack#environment-variables) in the same way.

```bash
$ NODE_ENV=development vp run build    # first run
$ NODE_ENV=production vp run build     # cache miss: env 'NODE_ENV' changed
```

### `cache.untrackedEnv`

- **Type:** `string[]`
- **Default:** see below

Environment variables passed to the task process but **not** included in the cache fingerprint. Changing these values won't invalidate the cache.

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      untrackedEnv: ['CI', 'GITHUB_ACTIONS'],
    },
  },
}
```

`untrackedEnv` accepts the same wildcard and `!` exclusion patterns as [`env`](#cache-env).

Do not put a variable in `untrackedEnv` if its value changes the task result. If a cache-reporting tool covers the variable through [automatic tracking](/guide/automatic-data-tracking#cooperative-tracking), leave it out of both `env` and `untrackedEnv`.

Common system, tool, and `VP_*` environment variables are passed through untracked by default. See [`DEFAULT_UNTRACKED_ENV`](https://github.com/voidzero-dev/vite-task/blob/e551e4071492ff8558eed5aa3e86c9b61c64a0dc/crates/vt_graph/src/config/mod.rs#L477) and [`vp_untracked_env_vars`](https://github.com/voidzero-dev/vite-plus/blob/main/packages/cli/binding/src/cli/mod.rs#L270) for the full list.

The defaults do not include platform, container, or credential variables such as `GITHUB_*`, `VERCEL_*`, `NEXT_*`, `DOCKER_*`, or `*_TOKEN`. Add each one that a task reads to `env` if its value changes the task result, or to `untrackedEnv` if it does not.

Color variables such as `FORCE_COLOR`, `NO_COLOR`, `COLORTERM`, `TERM`, and `TERM_PROGRAM` require an explicit `env` or `untrackedEnv` entry. If `FORCE_COLOR` isn't listed, Vite Task sets `FORCE_COLOR=1` to keep cached logs colored. Colors are stripped on display when the terminal can't render them.

### `cache.input`

- **Type:** `Array<string | { auto: boolean } | { pattern: string, base: "workspace" | "package" }>`
- **Default:** `[{ auto: true }]` (auto-inferred)

Vite Task automatically detects which files a command uses. See [Automatic Data Tracking](/guide/automatic-data-tracking) for the details and when to add manual config.

**Exclude files** from automatic tracking:

```ts [vite.config.ts]
tasks: {
  lint: {
    command: 'vp lint',
    cache: {
      // Use `{ auto: true }` to use automatic fingerprinting (default).
      // Keep the build task's `dist` folder from affecting this task.
      input: [{ auto: true }, '!dist/**'],
    },
  },
}
```

**Specify explicit files** only without automatic tracking:

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'vp build',
    cache: {
      input: ['src/**/*.ts', 'vite.config.ts'],
    },
  },
}
```

**Resolve patterns relative to the workspace root** using the object form:

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'vp build',
    cache: {
      input: [
        { auto: true },
        { pattern: 'shared-config/**', base: 'workspace' },
      ],
    },
  },
}
```

The `base` field is required and controls how the glob pattern is resolved:

- `"package"`: relative to the package directory
- `"workspace"`: relative to the workspace root

**Disable file tracking** entirely and cache only on command/env changes:

```ts [vite.config.ts]
tasks: {
  greet: {
    command: 'node greet.mjs',
    cache: {
      input: [],
    },
  },
}
```

::: tip
String glob patterns are resolved relative to the package directory by default. Use the object form with `base: "workspace"` to resolve relative to the workspace root.
:::

### `cache.output`

- **Type:** `Array<string | { auto: boolean } | { pattern: string, base: "workspace" | "package" }>`
- **Default:** automatic write tracking

Vite Task automatically archives files generated by a successful task run and restores them on a cache hit.

If you omit `output`, Vite Task uses automatic write tracking to choose those files. An output glob such as `dist/**` captures matching files that exist when the task finishes. Use a glob for [generators that skip unchanged files](/guide/automatic-data-tracking#generators-that-skip-unchanged-files).

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      output: ['dist/**', '!dist/cache/**'],
    },
  },
}
```

Use `{ auto: true }` to keep automatic write tracking while adding explicit output globs.

This is useful when a task writes files that should not be restored from the cache, such as a debug log:

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      output: [{ auto: true }, '!build.log'],
    },
  },
}
```

If a task writes outside its own package, use the object form with `base: "workspace"`:

```ts [vite.config.ts]
tasks: {
  build: {
    command: 'node build.mjs',
    cache: {
      output: [
        'dist/**',
        { pattern: 'shared-artifacts/**', base: 'workspace' },
      ],
    },
  },
}
```

Set `output: []` to disable output restoration for a cached task:

```ts [vite.config.ts]
tasks: {
  report: {
    command: 'node scripts/report.mjs',
    cache: {
      output: [],
    },
  },
}
```

Unlike `cache: false`, `output: []` still lets Vite Task fingerprint the task. On a cache hit, Vite Task skips the command and replays its terminal output. Use this for local caches when the task's output files are already there and do not need to be restored.

### `cache.remote`

- **Type:** `boolean`
- **Default:** `true`

Whether this task participates in experimental [remote caching](/guide/remote-caching) when a remote cache is configured.

Set `remote: false` to keep a task cached locally without reading from or writing to the remote cache:

```ts [vite.config.ts]
tasks: {
  'local-setup': {
    command: 'node scripts/local-setup.mjs',
    cache: {
      remote: false,
    },
  },
}
```

### `dotenv`

- **Type:** `boolean | string[]`
- **Default:** `false`

Inject variables from `.env.schema` and the local `.env` files into the task, and track them in its cache key. `true` selects every variable in the schema. An array uses the same pattern syntax as [`cache.env`](#cache-env).

```ts [vite.config.ts]
tasks: {
  seed: {
    command: 'node scripts/seed.ts',
    dotenv: true,
  },
  deploy: {
    command: 'node deploy.ts',
    dotenv: ['DEPLOY_*', '!DEPLOY_TOKEN'],
  },
}
```

Public values are fingerprinted by value. Sensitive values are fingerprinted through a salted hash, so the plaintext never enters the cache store. See [Dotenv Config](/config/dotenv#task-option-run-tasks-name-dotenv) and [Env Files](/guide/dotenv#using-env-files-in-tasks).

### `cwd`

- **Type:** `string`
- **Default:** package root

Working directory for the task, relative to the package root.

```ts [vite.config.ts]
tasks: {
  'test-e2e': {
    command: 'vp test',
    cwd: 'tests/e2e',
  },
}
```
