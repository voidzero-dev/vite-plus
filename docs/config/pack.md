# Pack Config

`vp pack` reads tsdown settings from the `pack` block in `vite.config.ts`. See [tsdown's configuration](https://tsdown.dev/options/config-file) for details.

Declare `pack` in the exported config or return it from a config function. Like a tsdown config file, `pack` can also be a function: `vp pack` calls it with the command-line options, such as `watch`, and builds the configs it returns. If a top-level Vite plugin supplies or changes `pack` in a `config` hook, move those settings into the exported block. The loader skips Vite config hooks.

Use `pack.plugins` for plugins that transform the bundle. Set `--from-vite` to reuse Vite plugins and aliases through tsdown. In watch mode, `vp pack` reloads the config when you edit it or a local file it imports.

## Example

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    dts: true,
    format: ['esm', 'cjs'],
    sourcemap: true,
  },
});
```

## Key Options

| Option              | Description                                                                                                                                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixedExtension`    | Defaults to `true` when `platform` is `'node'`, emitting `.mjs`/`.d.mts` + `.cjs`/`.d.cts`. Set to `false` in `"type": "module"` packages to emit `.js`/`.d.ts` + `.cjs`/`.d.cts`.                              |
| `deps.alwaysBundle` | Force matching packages to be bundled even if listed in `dependencies` or `peerDependencies` (replaces `noExternal`).                                                                                           |
| `deps.neverBundle`  | Keep matching packages external, or set `true` to externalize all dependencies (replaces `external`).                                                                                                           |
| `deps.onlyBundle`   | Allowlist of `node_modules` packages allowed in the bundle. Set to `false` to silence bundling hints cleanly when using `deps.alwaysBundle` with `dts: true` (avoids unused-entry notices on the `.d.ts` pass). |
| `banner`            | Prepend text (such as a license header or shebang) to emitted chunks. Accepts a string, `{ js?, css?, dts? }`, or a function `({ format, fileName }) => ...`.                                                   |

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    fixedExtension: false,
    banner: { js: '/* Copyright (c) Example */' },
    deps: {
      alwaysBundle: ['bundled-dep'],
      neverBundle: ['optional-peer'],
      onlyBundle: false,
    },
  },
});
```

## Environment Variables

`vp pack` replaces `import.meta.env.NAME` and `process.env.NAME` in the bundle when the variable name starts with `VITE_PACK_` or `TSDOWN_`. It reads the variables from the environment of the command and from the files in `envFile`. The environment takes precedence over the files. `vp pack` does not load `.env` unless `envFile` lists it.

Set `envPrefix` to use other prefixes. Your value replaces both defaults, and the `--env-prefix` flag replaces your value. The top-level `envPrefix` option of Vite does not apply to `vp pack`.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    envFile: '.env',
    envPrefix: ['MY_LIB_'],
  },
});
```

The values become part of the published files, so do not use a prefix that matches a secret.

In a cached [`vp run`](/guide/cache#environment-variables) task or script, `vp pack` gets the variables with these prefixes and adds them to the cache key. If your config or a plugin reads a variable from `process.env`, use a task that lists it in [`cache.env`](/config/run#cache-env), even when the variable has one of these prefixes.

An empty prefix selects all variables in a direct run. In a cached task, it does not add variables to the [clean environment](/guide/cache#environment-variables).

## Workspace

Set `workspace` in the root `pack` block to build several packages of a monorepo with one `vp pack` command. A glob or an array of globs selects package directories, and `true` selects every directory below the root that has a `package.json`. By default, `vp pack` skips `node_modules`, `dist`, `test`, `tests`, `temp`, and `tmp` directories. Set `workspace.exclude` to change this list.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    workspace: ['packages/*'],
  },
});
```

Each selected package builds with the root `pack` block. When the package has its own `vite.config.ts` with a `pack` block, that block merges over the root block, as a package `tsdown.config.ts` does in tsdown. Set `workspace.config` to `false` to use only the root block. CLI flags merge over both blocks, so a nested flag such as `--env.KEY` adds to the `env` objects of the blocks. To also build the workspace root as a package, add `'.'` to the globs, as in `['.', 'packages/*']`. The root then builds with its `pack` block one time.

`vp pack` builds a package only when an `entry` is set, for all formats or for one format in `format`, or when the package has a `src/index.ts` file. `vp pack --format esm` keeps the `format.esm` settings of each block, so a package with only an `esm` entry still builds. CLI flags take precedence over the settings of a format, so `vp pack src/cli.ts --format esm` builds `src/cli.ts`. So the workspace root needs no entry. The `name` in each `package.json` labels the log lines, and `vp pack --filter <name>` builds one package.

When you run `vp pack` in a package directory without its own `vite.config.ts`, the package uses the root `pack` block, and `vp pack` builds only that package.

Workspace mode builds the packages in parallel, without dependency order or task caching. `vp pack --concurrency <count>` limits the number of parallel builds for all packages together. To build packages that depend on each other, give each package a `vp pack` build script and run `vp run -r build`, which follows the [dependency order](/guide/run#recursive-r).
