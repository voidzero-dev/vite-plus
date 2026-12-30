# Running Binaries

Use `vpx`, `vp exec`, and `vp dlx` to run package binaries and scripts without switching between local installs, downloaded packages, and project-specific tools.

## Overview

`vpx` does one of two things, depending on its first argument:

- [`vpx <package>`](#running-package-binaries) runs a binary from a local or remote npm package, like `npx`.
- [`vpx <file>`](#running-scripts) runs a TypeScript or JavaScript file, like `tsx`, and [`vpx --watch <file>`](#watch-mode) runs it again when a file it uses changes, like `tsx watch`.

The other commands give stricter control over where a binary comes from:

- [`vp exec`](#vp-exec) runs a command from local `node_modules/.bin` directories, falling back to `PATH`.
- [`vp dlx`](#vp-dlx) runs a package binary without adding it as a dependency.

`vpx -v` or `vpx --version` prints the Vite+ version, like `vp --version`. In `package.json` scripts, `vpx` prints the version of the project's `vite-plus` package.

## Running Package Binaries

```bash
vpx [options] <pkg[@version]> [args...]
```

`vpx` looks for the binary in local `node_modules/.bin` directories, Vite+-managed global packages, and the system `PATH`, in that order. If none has it, `vpx` downloads the package and runs it via `vp dlx`. In a terminal, it [asks first](#download-confirmation). With `pkg@version`, `--package/-p`, or `--shell-mode`, it runs via `vp dlx` directly.

### Options

- `-p, --package <name>` installs the named package before running the command. Repeat it for each package, including the one that provides the command
- `-c, --shell-mode` executes the command inside a shell
- `-s, --silent` suppresses Vite+ output and only shows the command output
- `-y, --yes` downloads a package that is not installed without asking

### Examples

```bash
vpx eslint .
vpx create-vue my-app
vpx oxlint@1.85.0 --version
vpx -p cowsay -c 'echo "hi" | cowsay'
```

Package managers and `vp run` put `node_modules/.bin` first on `PATH`, so `package.json` scripts run the `vpx` bin of the project's `vite-plus` package. That bin does not need the global CLI, and it looks only in local `node_modules/.bin` directories. It runs an installed binary directly, as the global `vpx` does, and `pkg@version`, `--package/-p`, or `--shell-mode` via `vp dlx`. Without `--yes`, a binary that is not installed is an error, so a script never downloads a package by accident:

```
error: vpx: 'eslint' is not installed in node_modules
note: Add it to devDependencies, or run `vp dlx eslint` to download and run it.
```

### Download Confirmation

A mistyped name can be the name of another package on npm. So in a terminal, the global `vpx` asks before it downloads a package that is not installed:

```
$ vpx cowsay hello
? `cowsay` is not installed. Download and run it? ›
❯ Yes
  No
  Always allow downloads
  Never allow downloads
```

`Yes` and `No` count for this run only. `Always allow downloads` and `Never allow downloads` save the answer as `vpxDownload` in `config.json`, in the [config directory of Vite+](/guide/global-cli#vp-home):

```json [config.json]
{
  "vpxDownload": "allow"
}
```

- `"ask"` (default) asks in a terminal. In CI, or if nobody can answer, `vpx` downloads the package without asking.
- `"allow"` never asks.
- `"deny"` fails if the package is not installed, also in CI. `vpx --yes` still downloads it.

The question and the setting are only for a package name. `pkg@version`, a URL, a local package such as `./tool`, `--package/-p`, `--shell-mode`, and `vp dlx` say what to run, so they never ask and also work with `"deny"`.

## Running Scripts

```bash
vpx [--tsconfig <path>] [node options] <file> [args...]
```

`vpx` runs TypeScript and JavaScript files directly, without a `tsx` or `ts-node` dependency. Scripts run on the project's Node.js version, the same one [`vp node`](/guide/env) selects, with the [oxc-node](https://github.com/oxc-project/oxc-node) loader that ships with Vite+.

```bash
vpx ./scripts/seed.ts --dry-run
vpx scripts/build.mts
vpx --watch ./server.ts
vpx --env-file=.env ./scripts/migrate.ts
vpx --tsconfig tsconfig.scripts.json ./tools/gen.ts
```

### Files and Package Names

`vpx` runs its argument as a file when it is:

- a path (starting with `./`, `../`, or `/`; on Windows also `.\`, `..\`, a drive such as `C:\`, or `\\`) ending in `.ts`, `.mts`, `.cts`, `.tsx`, `.js`, `.mjs`, `.cjs`, or `.jsx`
- a name with one of those extensions that exists as a file, such as `scripts/seed.ts`
- a path to a file whose shebang runs `vpx` (see [Shebang Scripts](#shebang-scripts))

A missing path, or a missing name with a TypeScript extension, is an error: `vpx` never downloads a package for it. After Node.js options, such as `vpx --inspect seed.ts`, only a missing path is reported by `vpx`; Node.js reports a missing name itself. A name with a JavaScript extension that is not a file, such as `highlight.js`, runs the package of that name.

### Supported Syntax

- TypeScript syntax that Node.js type stripping rejects: enums, namespaces, parameter properties, and JSX
- Standard (TC39) decorators and `accessor` fields, or legacy decorators with `"experimentalDecorators": true`, including `emitDecoratorMetadata`
- tsconfig `paths`, `.js` specifiers that point at `.ts` files, and extensionless ones, in `import` and `require()`
- ESM and CommonJS, including `require()` of `.ts` files; a `.cts` file is CommonJS, so it uses `import x = require('...')` and `export =`, and `import`/`export` declarations there fail with an error that suggests renaming the file to `.mts`
- TypeScript published in `node_modules`
- `import.meta.glob` with relative patterns; see [Glob Imports](#glob-imports)
- tsconfig `jsx`, `jsxImportSource`, `jsxFactory`, `jsxFragmentFactory`, `useDefineForClassFields`, and `verbatimModuleSyntax`; see [JSX](#jsx) and [tsconfig](#tsconfig) for the defaults

::: warning
Do not put a standard decorator on an instance field with a quoted name, such as `@column 'first-name' = 'Ada'`. `vpx` stops with an error. Write the name in brackets: `@column ['first-name'] = 'Ada'`. `vp build`, `vp pack`, and `vp test` accept the quoted name, but the decorator gets `null` as `context.name`, and `context.access` reads and writes a property named `"null"` instead of the field.
:::

`vpx` does not type-check. Run [`vp check`](/guide/check) for that.

### Glob Imports

A script can find modules by pattern with Vite's [`import.meta.glob`](https://vite.dev/guide/features.html#glob-import). `vpx` needs no Vite config for it:

```ts
// src/server.ts, next to src/routes/health.ts
const routes = import.meta.glob('./routes/*.ts');
console.log(Object.keys(routes)); // [ './routes/health.ts' ]

for (const load of Object.values(routes)) {
  const route = await load();
}
```

`vpx` supports these forms:

- A relative pattern (`./` or `../`), or an array of them. A pattern that starts with `!` removes matches: `'!**/*.test.ts'` removes the test files, and `'!**/__tests__/**'` removes a folder with all its files.
- `eager: true`, which puts the modules in the object, in place of functions that import them. An eager call becomes static imports, so the modules run before the file's own imports, also when the call is in a branch that never runs. Set up the environment with `--env-file` or `--import`, not with `import './env.ts'`.
- `import: '<name>'`, which takes one export of each module.
- `base: './<folder>'`, which starts the patterns and the keys from another folder.
- `exhaustive: true`, which also matches names that start with `.` and files in `node_modules`, and `caseSensitive: false`.

The patterns and the options must be literals. An unsupported call throws a `TypeError` with the reason when the script runs it. `vpx` does not support:

- Patterns that start with `/`, and aliases such as `@/routes/*.ts`. Vite resolves them with its project root and its config, which a script does not have.
- Patterns that start with `**`. Write `'./**/*.ts'` instead of `'**/*.ts'`.
- `query` and `as`. Node.js loads a matched file as a module, not as text or a URL.

To read text files, take their paths from `Object.keys()`, which imports nothing:

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const files = Object.keys(import.meta.glob('./sql/*.sql'));
const sql = files.map((file) => readFileSync(join(import.meta.dirname, file), 'utf8'));
```

Each entry loads the file that its key names: `./routes/hello.js` loads `hello.js`, also when `hello.ts` is next to it.

A file that uses `import.meta.glob` is an ES module, like any file that uses `import.meta`. `vpx` replaces each direct call with the object before the file runs. So `typeof import.meta.glob` is `'undefined'`, and a call with a cast, such as `(import.meta as any).glob()`, fails. `vpx` does not replace calls in JavaScript dependencies.

A condition does not stop an eager call. If a script that also runs in Vite has an eager glob of `.vue` files behind `typeof import.meta.glob === 'function'`, Node.js still loads the `.vue` files and stops with a `SyntaxError`. Leave out `eager`, or move the call to its own file and import that file in the branch, for example with `await import('./pages.ts')`.

[`vp pack`](/guide/pack) and [`vp build`](/guide/build) do not support every pattern that `vpx` supports, and print no warning when a pattern matches nothing. If you also bundle the script:

- Write `{ts,tsx}` instead of `(ts|tsx)`, and `[1-3]` instead of `{1..3}`.
- Write `'!**/*.test.ts'` instead of `'!./**/*.test.ts'`, and `'!**/__tests__/**'` instead of `'!**/__tests__'`.
- Copy the text files that the script reads, for example with `vp pack ./src/server.ts --copy src/sql`.

For the type of `import.meta.glob`, list `vite-plus/client` next to the Node.js types in the tsconfig: `"types": ["node", "vite-plus/client"]`. That entry also declares `import.meta.env`, which a script does not have. Pass the type of the modules as a type argument, such as `import.meta.glob<{ default: Handler }>('./routes/*.ts')`. Without it, each module is `unknown`.

[`vpx --watch`](#watch-mode) runs the script again when a matching file is added, removed, or renamed.

### Options

- `--tsconfig <path>` applies one tsconfig to every file (see [tsconfig](#tsconfig))
- `--watch` runs the file again when a file it uses changes (see [Watch Mode](#watch-mode))
- Node.js options before the file, such as `--inspect`, `--test`, `--env-file`, `--require`, and `--import`, are passed to Node.js; modules loaded with `--require` and `--import` can be TypeScript too
- Everything after the file, including `--`, is passed to the script

### Shebang Scripts

Scripts can use `vpx` as their interpreter. Make the file executable and keep its extension:

```ts
#!/usr/bin/env vpx
// scripts/release.ts
```

In projects without a global `vp` install, `#!/usr/bin/env vpx` resolves the local `node_modules/.bin/vpx` when invoked through `npm run` / `vp run` or with `PATH="$PWD/node_modules/.bin:$PATH" ./scripts/release.ts`. Keep `#!/usr/bin/env vpx` rather than switching to `node --import`.

### In `package.json` Scripts

The `vpx` bin of the `vite-plus` package runs scripts on its own, so `"seed": "vpx ./scripts/seed.ts"` works in `package.json` scripts without the global CLI. It runs them on the Node.js that started it, which inside `vp run` and package manager scripts is the project's version.

### Compile Cache

`vpx` keeps the compiled code of a script in `node_modules/.cache/oxc-node`, so its next start is faster. This is the [module compile cache](https://nodejs.org/api/module.html#module-compile-cache) of Node.js, and `oxnode` uses the same folder. You can delete the folder at any time.

`vpx` does not use the cache:

- in CI
- when test coverage is on from the start, with `--experimental-test-coverage`, `NODE_V8_COVERAGE`, or a Node.js config file
- for a script from stdin, or a URL after `--entry-url`
- for a script without a `node_modules` folder in its directory or a parent directory

To turn it off, set `NODE_DISABLE_COMPILE_CACHE=1`. To use another folder, set `NODE_COMPILE_CACHE`.

If a script turns on coverage itself, for example with `run({ coverage: true, isolation: 'none' })` from `node:test`, set `NODE_DISABLE_COMPILE_CACHE=1` before you start `vpx`. Otherwise, the next runs can report less branch coverage, because Node.js has less detail for a function from the cache.

### Using Node.js Directly

To run TypeScript with `node`, use `--import vite-plus/register`. This registers the Vite+ TypeScript loader before your script runs:

```bash
node --import=vite-plus/register ./scripts/seed.ts
node --import vite-plus/register --test ./test/example.test.ts
NODE_OPTIONS='--import=vite-plus/register' node ./scripts/seed.ts
```

Install `vite-plus` in the project first. Node.js resolves `vite-plus/register` from the project. The loader provides the same TypeScript transforms, [glob imports](#glob-imports), tsconfig resolution, and source maps as `vpx`, and requires the same Node.js versions as Vite+.

If a tool starts Node.js itself, add `--import vite-plus/register` to its Node.js arguments or `NODE_OPTIONS`. Replace an existing `--import tsx` argument with `--import vite-plus/register`. For example, an AVA configuration can use:

```json
{
  "ava": {
    "nodeArguments": ["--import=vite-plus/register"]
  }
}
```

Keep the tool's existing TypeScript file patterns and other settings. A JavaScript launcher can also run `await import('vite-plus/register')` before dynamically importing a TypeScript file. A static TypeScript import in that launcher is resolved before registration, so use `--import` for static imports.

`fork()` and workers inherit the `--import` option through Node.js arguments. `NODE_OPTIONS` also passes the option to spawned Node.js processes. Replacing a child's arguments or environment follows Node.js's normal inheritance rules.

To select a tsconfig, set `VP_SCRIPT_TSCONFIG=tsconfig.scripts.json`. The existing `TSX_TSCONFIG_PATH` variable also works, with `VP_SCRIPT_TSCONFIG` taking precedence. Otherwise the [usual tsconfig discovery](#tsconfig) applies. Each worker selects its config from its own environment, so workers can use different configs without changing their parent.

Node.js owns its flags, test discovery, and native watch mode. `node --watch` does not know the patterns of `import.meta.glob`, so it does not run the script again for a new file that matches one; [`vpx --watch`](#watch-mode) does. Eval and stdin can import TypeScript files, but their input text is not transformed. Modules loaded with `--require` run before modules loaded with `--import`. To load a TypeScript setup file, put `--import ./setup.ts` after `--import vite-plus/register`. Repeated imports of `vite-plus/register` are harmless, including when a tool already runs under `vpx`.

The [compiler differences from tsx](#coming-from-tsx) also apply when you use `vite-plus/register`.

### Watch Mode

```bash
vpx --watch [watch options] [node options] <file> [args...]
```

`vpx --watch` runs a file and runs it again when a file it uses changes, like `tsx watch`. It is not Node.js's own watch mode: `vpx` runs oxc-node's watcher (`oxnode watch`) instead, which runs the file with the `vpx` loader.

```bash
vpx --watch ./src/server.ts --port 3000
vpx --watch --include "./config/*.json" --exclude "src/**/*.test.ts" ./src/server.ts
vpx --watch --inspect --clear-screen=false ./src/index.ts
```

It watches every file the script imports or requires (in worker threads too), the tsconfig files `vpx` read and the ones they `extends`, the files a failed import looked for, so creating one reruns the script, and `--env-file` files. Imported files in `node_modules` are not watched unless `--include` names them.

It also reruns the script when a file that matches an [`import.meta.glob`](#glob-imports) pattern is added, removed, or renamed, also in `node_modules`. An edit of a matching file reruns the script only when the script imported that file. For files that the script reads itself, add `--include` with a pattern relative to the working directory, such as `--include "./src/sql/*.sql"`. If each run creates or deletes files that the script's own pattern matches, add `--exclude` for these files. Otherwise, each run can start the next one.

Some imports need an option too:

- Vite bundles a config that the script loads with `loadConfigFromFile()`, so an edit of the config does not rerun the script. Name it with `--include ./vite.config.ts`.
- A worker that starts from a string (`eval: true`) or with its own `execArgv` or `env` can go unwatched. Name the files it loads with `--include`.
- A file that the script creates, imports, and deletes can rerun it in a loop too. Name it with `--exclude`.

Press Return to rerun at once. Ctrl+C stops the script and the watcher; press it again to force kill. `vpx --watch --help` lists the options:

- `--include <glob>` also watches matching files, and `--exclude <glob>` never watches them
- `--clear-screen=false` (or `--no-clear-screen`) keeps the output of earlier runs; the screen is cleared only on a terminal
- `--kill-signal <signal>` stops the script before a rerun (default `SIGTERM`), and `--kill-timeout <ms>` force kills it after that long (default 5000)
- `--rerun-on-enter=false` (or `--no-rerun-on-enter`) leaves stdin to the script
- `--poll[=<ms>]` polls files instead of using file system events, for Docker, WSL, and network drives
- `--tsconfig <path>` applies one tsconfig to every file, as for `vpx <file>`

`tsx watch`'s `--ignore` and `--no-cache` and its `CHOKIDAR_USEPOLLING` variable work too (`--no-cache` does nothing: `vpx` has no transform cache), and so do the Node.js watch mode options `--watch-preserve-output` and `--watch-kill-signal`, so scripts written for `tsx watch` or `node --watch` move over. `--watch-path`, which would start Node.js's watch mode, is an error that points to `--include`, and so are `--test`, `--eval`, and other options that run no file. Other Node.js options go before the file.

### tsconfig

`vpx` reads compiler options from a tsconfig but does not type-check with it. Each file uses the nearest `tsconfig.json` above it that includes it through `files`, `include`, `exclude`, or project `references`, as `tsc` does, and `extends` is followed. `include` covers a JavaScript file only with `"allowJs": true`. Files in `node_modules` use no tsconfig, and neither does a file that no tsconfig includes, so it gets the defaults below. Such a file still resolves `paths` aliases through the nearest `tsconfig.json` above it, as tsx does: with a root tsconfig whose `include` is `["src"]`, a script in `scripts/` can import the same aliases as `src/`. Because the config depends on the file's location, not on the working directory, `vpx` compiles a file the same way wherever it runs from.

`--tsconfig <path>` applies one config to every file instead, including files that config does not include. Without `--tsconfig`, `TSX_TSCONFIG_PATH`, `TS_NODE_PROJECT`, or `OXC_TSCONFIG_PATH` can select a config, in that order. If `--tsconfig` names a file that does not exist, `vpx` exits with an error. If one of these variables does, or a tsconfig fails to parse, `vpx` prints a warning and runs without that config.

A file that no tsconfig applies to runs as if its `compilerOptions` were empty:

| Option                            | Without a tsconfig                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`                          | The module format comes from `package.json` `"type"`: ESM with `"module"`, CommonJS otherwise. `.mts` is always ESM and `.cts` always CommonJS. A file that uses `import` or `export` runs as ESM in any package; a tsconfig `module` can change that (see [CommonJS Packages](#commonjs-packages)). With a tsconfig `module` of `es2015`, `es2020`, `es2022`, or `esnext`, `.ts` and `.tsx` files run as ESM regardless of `"type"`. |
| `paths`, `baseUrl`                | None. Imports resolve as in Node.js, plus `.js` to `.ts` or `.tsx`, `.mjs` to `.mts`, `.cjs` to `.cts`, and extensionless imports.                                                                                                                                                                                                                                                                                                    |
| `useDefineForClassFields`         | `true`: class fields have `[[Define]]` semantics and run natively, as with a `target` of `ES2022` or later. In a class with decorators, they are compiled. A lower `target` switches to `[[Set]]` semantics, as in `tsc`.                                                                                                                                                                                                             |
| `experimentalDecorators`          | `false`: decorators are standard ones, and a parameter decorator fails with an error that asks for this option.                                                                                                                                                                                                                                                                                                                       |
| `emitDecoratorMetadata`           | `false`.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `jsx`, `jsxImportSource`          | The automatic runtime, importing `react/jsx-runtime` (see [JSX](#jsx)).                                                                                                                                                                                                                                                                                                                                                               |
| `verbatimModuleSyntax`            | `false`: imports whose bindings are unused at runtime are removed, with their side effects.                                                                                                                                                                                                                                                                                                                                           |
| `rewriteRelativeImportExtensions` | `false`. `./file.ts` imports work either way.                                                                                                                                                                                                                                                                                                                                                                                         |

Types are removed, and enums, namespaces, and parameter properties are compiled, whatever the tsconfig says. `strict`, `lib`, and other type-checking options have no effect, and `target` only changes the class field default.

### CommonJS Packages

`vpx` compiles a `.ts` or `.tsx` file that uses `import` or `export` to CommonJS, as `tsc` does, when its `package.json` has `"type": "commonjs"` and its tsconfig `module` is `commonjs`, `node16`, `node18`, `node20`, or `nodenext`. With `"allowJs": true`, this applies to `.js` and `.jsx` files too. `__filename`, `__dirname`, and `require` work in such a file.

The file runs as an ES module instead when it uses `import.meta` or top-level `await`, when `package.json` has no `"type"`, or on Node.js 22.18.0 to 22.22.2.

`require()` finds the same files as `import`, in both the compiled output and your own calls. `./lib.js` and `./lib` find `lib.ts`, and tsconfig `paths` apply. When a compiled `lib.js` is next to `lib.ts`, a TypeScript file gets `lib.ts`, and a JavaScript file that names `./lib.js` gets `lib.js`. Node.js caches a relative `require()` per folder: if a JavaScript file and a TypeScript file in one folder both require `./lib.js`, both get the file that the first call found.

### JSX

`.jsx` and `.tsx` files compile to calls into a JSX runtime, React's by default. Install the runtime they use, `react` or the package named by `jsxImportSource`; Vite+ does not ship one. tsconfig options select the runtime:

| tsconfig `jsx`                 | Output                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| not set, or `"react-jsx"`      | The automatic runtime: `jsx()` and `jsxs()` from `<jsxImportSource>/jsx-runtime`, with `jsxImportSource` defaulting to `react`     |
| `"react-jsxdev"`               | The development runtime: `jsxDEV()` from `<jsxImportSource>/jsx-dev-runtime`, with the file name, line, and column of each element |
| `"react"`                      | The classic runtime: `React.createElement()`, or `jsxFactory`, with fragments as `React.Fragment`, or `jsxFragmentFactory`         |
| `"preserve"`, `"react-native"` | The automatic runtime, because Node.js cannot run JSX                                                                              |

A classic factory that the file imports, such as `import { h, Fragment } from 'my-jsx'`, is kept even though only JSX uses it.

Pragma comments override the tsconfig for that file:

```tsx
/** @jsxImportSource my-jsx */
```

```tsx
/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
import { h, Fragment } from 'my-jsx';
```

When a file has both `@jsx` and `@jsxImportSource`, `@jsxImportSource` selects the automatic runtime and `@jsx` is ignored. Pragmas are read from every comment in the file, so prose such as `// @jsxImportSource is set above` in an ordinary comment changes the runtime too.

A `.jsx` file gets a tsconfig's JSX options only when that tsconfig sets `"allowJs": true`, as in `tsc` and tsx. Otherwise it uses the defaults above.

JSX that depends on a compiler plugin is not supported. `vpx` compiles JSX only into calls to a runtime's `jsx()`, `jsxs()`, and `jsxDEV()` exports or to a classic factory. A setup that relies on a Babel or bundler plugin to transform JSX, usually with `"jsx": "preserve"`, fails at runtime or loses what that plugin adds.

### Coming from tsx

`vp migrate` rewrites tsx commands in `package.json` scripts to `vpx` and removes the `tsx` devDependency once nothing uses it; see [tsx to `vpx`](/guide/migrate-rules#tsx-to-vpx). Most scripts that run with tsx run with `vpx` unchanged. These differences can need a change:

- **JSX default**: without a tsconfig `jsx` option, tsx compiles JSX to `React.createElement()`, which needs `React` in scope, while `vpx` uses the automatic runtime. Set `"jsx": "react"` to keep the classic output. Because of its default, tsx also ignores a lone `/** @jsxImportSource … */` comment unless the file has `/** @jsxRuntime automatic */` or the tsconfig sets `"jsx": "react-jsx"`; `vpx` applies the comment on its own.
- **tsconfig selection**: tsx takes one `tsconfig.json`, the nearest one to the working directory. `vpx` takes, for each file, the nearest one that includes the file (see [tsconfig](#tsconfig)), so a file in a package with its own `tsconfig.json` can get other options. To use one config for every file, pass `--tsconfig tsconfig.json`, or set `TSX_TSCONFIG_PATH=tsconfig.json` for `vite-plus/register`. `vpx` then applies the config to files that it does not include, too. tsx applies transform options such as `experimentalDecorators` only to files that the config includes, but it can still use `paths` and `baseUrl` to resolve imports from other files. With `"include": ["src"]`, for example, `scripts/seed.ts` gets the transform options of the config only under `vpx --tsconfig`.
- **Legacy and standard decorators**: the selected tsconfig decides the kind. A file that gets another `experimentalDecorators` value under `vpx` changes between legacy and standard decorators, and `vp migrate` does not warn about it. A decorator can then get other arguments without an error from `vpx`. `vpx` rejects parameter decorators when `experimentalDecorators` is disabled.
- **Decorated fields with a quoted name**: tsx runs a standard decorator on an instance field such as `@column 'first-name' = 'Ada'`, and `vpx` stops with an error. Write the name in brackets (see [Supported Syntax](#supported-syntax)).
- **`.cts` files with `import` or `export`**: tsx compiles them to CommonJS, and `vpx` reports an error. Rename the file to `.mts`, or write it with `import x = require()` and `export =`.
- **`import` in a CommonJS package**: in a package without `"type": "module"`, tsx compiles a `.ts` or `.js` file that uses `import`, `export`, or `import.meta` to CommonJS, so `__filename`, `__dirname`, and `require` still work. `vpx` does so only with `"type": "commonjs"` and a matching tsconfig `module` (see [CommonJS Packages](#commonjs-packages)). It runs other such files as ES modules, as Node.js does, so they are not defined, and a default import of it from an ES module gets its default export rather than the whole module. Use `import.meta.filename`, `import.meta.dirname`, and `createRequire(import.meta.url)` instead.
- **Names from CommonJS modules**: when `vpx` runs a file as an ES module, Node.js stops the script if an import names something that Node.js cannot find in the source of a CommonJS module. Examples are `import { groupBy } from 'lodash'`, and `import { host } from './config'` when `config.js` contains `module.exports = { port: 3000, host: 'x' }`. With `import * as _ from 'lodash'`, `_.groupBy` is `undefined`. tsx compiles these imports to `require()` and reads the names at run time. Import the default export and read the names from it: `import _ from 'lodash'`.
- **Types without `type`**: `export { Options } from './types'` fails with `vpx` when `Options` is an interface or a type alias, because the file runs as an ES module and `./types` has no such export. With tsx, the name is `undefined`. Write `export { type Options } from './types'` or `export type { Options }`. The tsconfig option [`isolatedModules`](https://www.typescriptlang.org/tsconfig/#isolatedModules) makes TypeScript report these exports.
- **Default import of compiled CommonJS**: for a CommonJS module that sets `__esModule`, tsx gives `exports.default` to a default import. `vpx` gives the whole `module.exports`, as Node.js does, so read `.default` from it. `vp migrate` does not look for this difference.
- **ES tsconfig `module`**: with a tsconfig `module` of `es2015`, `es2020`, `es2022`, or `esnext`, `vpx` runs every `.ts` and `.tsx` script as an ES module, while tsx ignores this option. A script that uses `require()` or `__dirname` without `import` or `export` then fails. A file that uses them and that `require()` or `--require` loads fails too when it imports or exports a type, for example with `import type`. Use `import`, or rename a `.ts` file to `.cts`.
- **`module.exports` in an ES module**: in an `.mts` file, or a `.ts`, `.tsx`, or `.jsx` file of a `"type": "module"` package, tsx still defines `module` and `exports` when the script uses them, unless it has another `export`, `import.meta`, or a top-level `await`. `vpx` defines neither there, as in Node.js, so `module.exports` and `export =` fail. Use `export`, or rename a `.ts` or `.mts` script without `import` to `.cts`.
- **Paths without an extension**: `tsx scripts/seed` runs `scripts/seed.ts`, while `vpx` takes `scripts/seed` for a package name (see [Files and Package Names](#files-and-package-names)) and does not find `./scripts/seed`. Write `vpx scripts/seed.ts`.
- **Signals**: tsx turns `SIGINT` and `SIGTERM` into exit codes 130 and 143 and runs `process.on('exit')` handlers first. Under `vpx` the signal ends the script, as it does under Node.js, so clean up in a `process.on('SIGINT')` or `process.on('SIGTERM')` handler.
- **Node.js version**: `vpx` needs Node.js `^22.18.0 || ^24.11.0 || >=26.0.0`, while tsx also runs on older releases.
- **Watch mode**: `tsx watch` becomes `vpx --watch`, which takes tsx watch's options (see [Watch Mode](#watch-mode)). It also reruns the script on tsconfig edits and when a file a failed import looked for is created, which tsx watch misses.
- **Eval, REPL, and `--check`**: `vpx --eval`, the REPL, and `vpx --check` do not transform TypeScript.
- **`node --import tsx`**: replace it with [`node --import vite-plus/register`](#using-node-js-directly), including in tool settings and `NODE_OPTIONS`.
- **Other loaders**: replace `--import tsx` with `--import vite-plus/register`. Registering both TypeScript loaders makes them compete for the same files.

### Coming from oxnode

`vp migrate` can replace `oxnode <file>` with `vpx <file>` and `oxnode watch <file>` with `vpx --watch <file>`. Both use oxc-node's transformer and watcher. Node.js commands and literal `NODE_OPTIONS` assignments that load `@oxc-node/core/register` use `vite-plus/register` instead. Migration removes the standalone development dependencies only when no remaining commands or imports need them. See [oxnode to `vpx`](/guide/migrate-rules#oxnode-to-vpx).

### Coming from ts-node

`vp migrate` can replace supported transpile-only ts-node commands with `vpx`. Supported Node.js preloads and literal `NODE_OPTIONS` assignments use `vite-plus/register`. Migration keeps commands that type-check because neither replacement performs that check. Custom compiler settings and remaining loader or API usage can also keep `ts-node` installed. See [ts-node to `vpx`](/guide/migrate-rules#ts-node-to-vpx).

## `vp exec`

Use `vp exec` to run tools already installed in your project or available in your environment.

```bash
vp exec <command> [args...]
```

Examples:

```bash
vp exec eslint .
vp exec tsc --noEmit
```

## `vp dlx`

Use `vp dlx` for one-off package execution without adding the package to your project dependencies. See the [dlx command reference](/guide/package-management/dlx) for options and package-manager compatibility.

```bash
vp dlx <package> [args...]
```

Examples:

```bash
vp dlx create-vite
vp dlx oxlint@1.85.0 --version
```
