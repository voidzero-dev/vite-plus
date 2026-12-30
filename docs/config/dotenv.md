# Dotenv Config

::: warning Experimental
The `dotenv` config and the `.env.schema` support are experimental and may change. See [Env Files](/guide/dotenv).
:::

The `dotenv` block in `vite.config.ts` controls how `vp dev`, `vp build`, `vp preview`, and `vp test` load `.env.schema`. The config must export `defineConfig(...)` from `vite-plus`. The defaults suit most projects.

## Example

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  dotenv: {
    // Load the schema when the project has one.
    schema: 'auto',
    // Fail `vp build` when the client output has the value of a secret.
    scanBuildOutput: true,
    // Built server code reads the env that `varlock run` gives to its process.
    ssrInjectMode: 'init-only',
  },
});
```

These are the defaults.

## `schema`

- **Type:** `'auto' | boolean`
- **Default:** `'auto'`

Controls whether the schema loads:

- `'auto'`: load it when the root of the app, or else Vite's `envDir`, has `.env.schema` or a `package.json` that sets `varlock.loadPath`.
- `true`: require it. The command fails when there is no schema, or when varlock loads no file. Use this in a project that must never run without validation, for example when `.dockerignore` can leave the schema out of a container build.
- `false`: never load it. Vite reads the `.env` files itself, and Vite+ does not look for secrets in `import.meta.env` and in the build output.

The root of the app is the `root` of the final config, which the command line can set, as in `vp build apps/web`. See [Where the schema is](/guide/dotenv#where-the-schema-is).

In a test run, `false` in the root config also applies to its projects, unless a project sets `true`. See [Test projects](/guide/dotenv#test-projects).

## `scanBuildOutput`

- **Type:** `boolean`
- **Default:** `true`

Fail `vp build` when a file of the client output has the value of a sensitive item. The error names the item and the position. See [The scan of the build output](/guide/dotenv#the-scan-of-the-build-output) for what it finds.

To allow the value of one item, set `@sensitive={preventLeaks=false}` on it in the schema, which also turns off the check of HTTP responses for it. The scan does not read server output, and it does not run when `build.write` is `false`.

## `ssrInjectMode`

- **Type:** `'init-only' | 'auto-load' | 'resolved-env'`
- **Default:** `'init-only'`

Controls how the server code that `vp build` writes gets the env:

- `'init-only'`: the server reads the env that `varlock run` gives to its process. Start it with a script such as `"start": "varlock run -- node dist/server/entry.js"`, or with `vp dotenv exec --` in a terminal.
- `'auto-load'`: the server loads `.env.schema` when it starts, so start it with `node`. The schema, the env files, and the variables that they read must be there. To start without the files, write a [frozen env](https://varlock.dev/guides/frozen-env/) with `vp exec varlock freeze`.
- `'resolved-env'`: the build writes the values into the server output, secrets included, so the build needs all of them. To encrypt them, see [encrypted deployments](https://varlock.dev/guides/encrypted-deployments/). The cache of `vp run` stores this output, also in a remote cache, so set `cache: false` for the build task or encrypt the values.

In each mode, the build also writes the values of public items into the server code, unless they are `@dynamic`. See [Build time and run time](/guide/dotenv#build-time-and-run-time).

The server code imports `varlock` at run time in each mode, so keep it in `dependencies`. Client output has only public values. `vp test` always uses `'init-only'`. See [Server-side rendering](/guide/dotenv#server-side-rendering).

## Redaction

The schema controls how varlock masks secrets in logs and checks HTTP responses. Use `@redact=false` or `@preventLeaks=false` in its header, or `@sensitive={redact=false}` on one item. See the [root decorators](https://varlock.dev/reference/root-decorators/) and the [item decorators](https://varlock.dev/reference/item-decorators/) of varlock.
