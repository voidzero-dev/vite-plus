# Dotenv Config

`vp dev`, `vp build`, `vp preview`, and `vp test` load and validate `.env` files against `.env.schema` when the file exists. The `dotenv` block in `vite.config.ts` controls that loading. See [Env Files](/guide/dotenv).

Every option has a default that works for a project with a `.env.schema` file at the root. Most projects do not need this block.

## Example

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  dotenv: {
    // Load and validate `.env.schema`. Defaults to `'auto'`: on when the
    // file exists at the project root, off otherwise.
    schema: 'auto',
    // Redact sensitive values from console output in dev and server code.
    // Defaults to true, except under `vp test` where it defaults to false.
    redact: true,
    // Fail `vp build` when a sensitive value appears in the output.
    // Defaults to true.
    scanBuildOutput: true,
  },
});
```

## `schema`

- **Type:** `'auto' | boolean | string`
- **Default:** `'auto'`

Controls whether and where the schema loads:

- `'auto'`: load `.env.schema` from the project root when it exists.
- `true`: require a schema. Fail when `.env.schema` is missing. Use this in a project that must never run without validation.
- `false`: never load a schema, even when the file exists. Vite's own `.env` handling applies.
- A path: load the schema from that file or directory instead of the root, for example `'./config/env'`. Relative paths resolve from the config file. When a directory is given, `.env.schema`, `.env`, `.env.local`, and the environment files in that directory are loaded in the [usual order](/guide/dotenv#file-loading-order).

Vite's `envDir` option is ignored while a schema is active. Vite+ prints a `note:` line when both are set.

## `redact`

- **Type:** `boolean | { console?: boolean; stdout?: boolean }`
- **Default:** `true` for `vp dev`, `vp build`, and `vp preview`; `false` for `vp test`

Redaction replaces sensitive values with `▒` characters before they reach the terminal.

- `console`: patch `console.log`, `console.error`, and the other console methods. This is what most projects want.
- `stdout`: also patch `process.stdout.write` and `process.stderr.write` for non-TTY output. Values split across two writes can be partly exposed, so Vite+ prints a one-time warning when this layer is on.
- `true` is `{ console: true, stdout: false }`. `false` disables both.

Under `vp test`, redaction is off by default because patched console methods interfere with reporters and snapshot output. Set `redact: true` to turn it on there too.

The build-output scan and the HTTP response guard are not affected by this option. Use the schema decorators `@preventLeaks=false` or `@sensitive={redact=false}` to exempt one variable.

## `scanBuildOutput`

- **Type:** `boolean`
- **Default:** `true`

After `vp build` writes its output, scan every emitted file for a plaintext copy of a sensitive value. On a hit, the build fails and the error names the variable and the file. Set to `false` for a server-only build where every value is allowed in the output, or run [`vp dotenv scan dist/`](/guide/dotenv#vp-dotenv-scan) yourself at another point in the pipeline.

## Task option: `run.tasks.<name>.dotenv`

- **Type:** `boolean | string[]`
- **Default:** `false`

Set on a [task](/config/run#tasks) to inject schema variables into the task process and track them in its cache key:

```ts [vite.config.ts]
export default defineConfig({
  run: {
    tasks: {
      seed: { command: 'node scripts/seed.ts', dotenv: true },
      deploy: { command: 'node deploy.ts', dotenv: ['DEPLOY_*', '!DEPLOY_TOKEN'] },
    },
  },
});
```

- `true`: every variable in the schema.
- An array of patterns: the same syntax as [`cache.env`](/config/run#cache-env), with `*` wildcards and `!` exclusions.

Selected variables behave as if listed in `cache.env`. Public values are fingerprinted by value. Sensitive values are fingerprinted through a salted hash, so the plaintext never enters the cache store and a rotated secret still invalidates the cache. A variable matched by both `dotenv` and [`cache.untrackedEnv`](/config/run#cache-untrackedenv) is passed through but not fingerprinted.

Resolution runs once per `vp run` invocation and is shared by every task that opts in.
