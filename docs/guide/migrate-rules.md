# Migration Rules

This reference describes exactly what `vp migrate` does to a project: how it updates dependencies, rewrites source imports and package scripts, and adjusts package-manager configuration. See the [migration guide](./migrate.md) for the command overview and workflow.

Except for [Before You Migrate](#before-you-migrate), which lists steps you take yourself, everything below describes automatic behavior.

## Before You Migrate

1. Run `vp upgrade` so the global CLI has the latest migration rules. A stale local `vite-plus` is not a blocker: when the project's local copy is older, migration delegates to the global CLI.
2. Upgrade the project to Vite 7+ and Vitest 4+ when necessary. If a package lists electron-vite in `dependencies` or `devDependencies`, upgrade it to 6+, the first stable release that supports Vite 8. Migration stops when it finds an older version, but it checks Vite only at the workspace root. With npm, a Vite 5 at the root of `node_modules` that only VitePress 1 uses doesn't stop migration, unless the root `package.json` allows Vite 5 as an optional peer, or any `package.json` lists `@vitejs/plugin-vue` 5 or another major version of VitePress. When the root `package.json` already depends on `vite-plus`, migration skips the Vite and electron-vite checks.
3. Run `vp migrate` from the workspace root. Use `--no-interactive` in automated environments.
4. Review every changed manifest, package-manager config, source rewrite, and generated lockfile.
5. Validate with `vp install`, `vp check`, `vp test`, and `vp build`.

Migration is idempotent: running it again after a successful migration should not produce another diff.

## Upgrade vs. Full Setup

On a project that already depends on `vite-plus`, `vp migrate` performs an upgrade only: it updates dependencies and package-manager configuration and finalizes imports. It does not touch project setup.

- `--full` also runs the setup actions: git hooks, editor config, agent files, ESLint, Prettier, tsup, tsx, and varlock migration, framework shims, the tsconfig `baseUrl` fix, and the Volta to `.node-version` conversion.
- `--full` checks an existing Renovate config for the `group:vitePlus` preset. See [Dependency Bots](./upgrade-project.md#dependency-bots).
- `--hooks`, `--agent`, and `--editor` opt into a single setup action without `--full`.

When a default upgrade skips setup actions that would apply, it prints a hint to run `vp migrate --full`. Runner uses that `--full` keeps with a warning, such as a ts-node command that type-checks or a `require('ts-node').register()` call, do not trigger the hint. Fresh (non Vite+) projects always run the full migration.

## TanStack Router

TanStack Router regenerates `src/routeTree.gen.ts` on each build. In a monorepo, `vp create` and `vp migrate` add each app's path (for example, `apps/web/src/routeTree.gen.ts`) to the root `fmt.ignorePatterns` and `lint.ignorePatterns`. For an existing Vite+ workspace, run `vp migrate --full`. Add custom route tree paths to both lists manually.

If the CLI cannot safely add a root block, it shows a warning.

- If a spread such as `...shared` can supply the block, add the workspace-relative path to the shared config.
- If the root imports `defineConfig` from `vite`, `vp create` leaves it intact. To use Vite+ options, export a plain object or install `vite-plus` at the root and import its `defineConfig`.
- A new root block can override package settings, even in private packages without a name. For checks from the app directory, add `src/routeTree.gen.ts` to the app's `ignorePatterns`. For checks from the root, move package settings to [root overrides](./monorepo.md#root-config-with-overrides) and add the workspace-relative path to the root `ignorePatterns`.

## Oxlint JSON Inheritance

When `.oxlintrc.json` or `.oxlintrc.jsonc` uses `extends`, `vp migrate` resolves each file path relative to the config that declares it. It creates shared TypeScript configs and imports them through `lint.extends`, including nested inheritance. Oxlint applies the existing merge order, rule severities, and overrides. Plain `vp lint` uses the migrated rules without a `-c` flag.

Migration assumes ESM projects. Shared configs become sibling `.ts` files. Imports from JavaScript and TypeScript configs use `.js` specifiers, which Vite and TypeScript resolve to the generated source files without changing compiler settings. File-level TypeScript pragmas stay before generated imports. Workspace consumers reuse the same generated modules, including the workspace that owns a shared config. Migration defaults stay in each workspace's local `lint` block. Edit these TypeScript files to update shared settings. Original shared JSON and JSONC files remain available to other consumers; edits to those originals do not update the migrated configs.

JS-plugin declarations stay in their original config or override. Relative plugin paths become absolute paths at runtime through `fileURLToPath(new URL(..., import.meta.url))`. Explicit inherited `typeAware` and `typeCheck` settings take precedence over migration defaults.

Cleanup removes each completed workspace symlink independently. Shared aliases that remain on disk keep their targets and dependencies available.

A shared config's owner keeps `env`, `globals`, `settings`, and `ignorePatterns` at the top level of its `lint` block through references to the shared module. Edits to these fields apply to the owner. Other consumers do not inherit them.

Generated modules include a source marker. A later migration attempt reuses these modules without replacing user edits, so a preserved consumer can migrate after its conflict is resolved. Existing modules without a matching marker remain conflicts.

Failed merges and existing `lint` blocks record a pending marker in the Vite config, so an isolated failure can be retried after the conflict is resolved. A successful merge removes this marker. If a merged JSON file stays on disk, the Vite config records a completion marker. A later run that removes the file also removes this marker. After fixing an unreadable config, run `vp migrate` again to migrate the remaining consumers and remove JSON files that are no longer needed.

Shared config imports use literal paths so Vite and TypeScript can resolve filenames containing `#` or `%`. A relative import path containing `?` or a literal backslash requires a manual migration: Vite treats `?` as a query delimiter, and TypeScript treats backslashes as path separators. Migration preserves the JSON config and reports a warning in these cases.

Missing files, invalid JSON, inheritance cycles, conflicting output files, and package-local plugins that resolve differently from the Vite config directory produce a warning and leave the original config in place. Configs outside the project or workspace, configs inside `node_modules`, CommonJS Vite configs, and an existing `lint` block require a manual merge. Workspace JSON removal waits until all migration outcomes are known. Preserved JSON consumers retain their transitive dependencies, including configs whose owners migrated successfully. If an inheritance graph cannot be read, workspace JSON files are kept and their owners use shared modules, because the unreadable consumer can reference them. `vp lint` continues to reject string paths in `lint.extends`; path resolution happens only during migration.

## Oxlint and Oxfmt TypeScript Configs

`vp lint` and `vp fmt` read the `lint` and `fmt` blocks in `vite.config.ts`. They do not read `oxlint.config.ts`, `oxfmt.config.ts`, or the `.mts` variants. `vp migrate` keeps these files and imports them:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';
import type { OxlintConfig } from 'vite-plus/lint';

import oxfmtConfig from './oxfmt.config.js';
import oxlintConfig from './oxlint.config.js';

const lintConfig: OxlintConfig = oxlintConfig;

export default defineConfig({
  fmt: oxfmtConfig,
  lint: {
    ...lintConfig,
    options: {
      typeAware: true,
      typeCheck: lintConfig.options?.typeAware !== false,
      ...lintConfig.options,
    },
    jsPlugins: [
      ...(lintConfig.jsPlugins ?? []),
      { name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' },
    ],
    rules: {
      'vite-plus/prefer-vite-plus-imports': 'error',
      'vite-plus/vitest-matcher-types': 'error',
      ...lintConfig.rules,
    },
  },
});
```

Your settings override the migration defaults. Migration leaves out the `options` line when a `tsconfig.json` uses `baseUrl`.

In the config file, migration replaces `defineConfig` from `oxlint` or `oxfmt` with `satisfies` and a type from `vite-plus/lint` or `vite-plus/fmt`, so the project no longer needs the standalone package:

```ts [oxlint.config.ts]
import type { OxlintConfig } from 'vite-plus/lint';

export default {
  rules: { 'no-console': 'error' },
} satisfies OxlintConfig;
```

Scripts, lint-staged commands, and tasks that pass one of these files with `-c` or `--config` pass `vite.config.ts` instead. Migration prints a warning for a command that it cannot update, such as one with a variable in the path.

If migration keeps lint-staged, for example in a project with [Husky](./migrate.md#git-hook-tools), it leaves the lint-staged commands unchanged and keeps the `oxlint`, `oxfmt`, or `vitest` dependency that they run. To move to Vite+, replace `oxlint` with `vp lint` and `oxfmt` with `vp fmt` in them, and pass `vite.config.ts`.

If a composite project, such as `tsconfig.node.json`, lists `vite.config.ts`, migration adds the config and the local files that it imports to the list.

Some projects cannot compile these files. For example, a config that imports `../../oxlint.config.ts` needs `allowImportingTsExtensions`, and a project with an `outDir` rejects a file outside its root directory. In that case, migration leaves the config alone and prints a warning with the project and the TypeScript error.

If the project uses TanStack Router, the new `fmt` block also ignores `src/routeTree.gen.ts`.

Vite loads `vite.config.ts` as CommonJS when `package.json` has no `"type": "module"`. If a config needs ES modules there, for example because it imports a package without a CommonJS entry, migration creates `vite.config.mts`. It does not rename an existing `vite.config.ts`.

A new migration covers the root and each workspace package. In an existing Vite+ project, `vp migrate --full` covers the root and replaces the default blocks of an earlier migration.

Migration leaves the config alone and prints a warning in these cases:

- `vite.config.ts` already has your own `lint` or `fmt` block.
- `vite.config.ts` is CommonJS, or its export is not a config object that migration can edit.
- The config file has no default export.
- The config needs ES modules, and Vite loads the existing `vite.config.ts` as CommonJS.

A package that lists `oxlint` or `oxfmt` in `dependencies`, `optionalDependencies`, or `peerDependencies` keeps its config unchanged.

Oxlint and Oxfmt reject a directory that has two configs for one tool, such as `.oxlintrc.json` and `oxlint.config.ts`. A new migration checks the root and each workspace package, and `vp migrate --full` checks the root. If they find such a directory, they list the files and stop before they change the project. Keep one config, then run the command again.

## Vite Configs With a Spread

A spread such as `...shared` can also set `lint`, `fmt`, `pack`, or `staged`. The migration adds the merged block after the last spread, so that your settings apply:

```ts [vite.config.ts]
import { shared } from './shared.ts';

export default defineConfig({
  ...shared,
  fmt: { semi: false },
});
```

The migration does not read the shared config, and the block replaces the whole `fmt` block of it. The source file, such as `.oxfmtrc.json`, stays, and a warning asks you to check the block. Then delete the file. The `lint-staged` rules in `package.json` still move to `staged`, because hook setup needs one set of rules.

The same applies to `return config` if `config` comes from a function or another file. The default blocks that the migration adds stay before the spread, so the shared settings replace them.

## References to Oxlint and Oxfmt Configs

The first `vp migrate` merges `.oxlintrc.json(c)` and `.oxfmtrc.json(c)` into the `lint` and `fmt` blocks. In an existing Vite+ project, `vp migrate --full` merges only the configs in the root. It does not merge a config that a Vite config, a `package.json` script, a lint-staged config, or a Git hook selects. If nothing else names a merged config, the migration updates the `package.json` scripts that select it, then deletes the JSON file:

| Before                                          | After                                   |
| ----------------------------------------------- | --------------------------------------- |
| `oxlint -c .oxlintrc.json src`                  | `vp lint src`                           |
| `oxlint -c ../../.oxlintrc.json` (in a package) | `vp lint -c ../../vite.config.ts`       |
| `oxfmt -c packages/app/.oxfmtrc.json` (root)    | `vp fmt -c packages/app/vite.config.ts` |

If another file or script names a merged config, such as a CI workflow, a `prelint` script or its Node.js helper, or a custom Oxlint config, the migration keeps the JSON file and the `-c` flags that select it, and lists the files that use it. Such a file or script can write new rules to the JSON file before a tool reads it. Commands in the Vite config, such as `staged` and `run.tasks`, count as other uses because they can run in another directory. The migration searches the project directory and the files that the scripts name, so a match in a code comment also keeps the file. A workflow outside the project directory, other files in gitignored directories, Markdown files, and lockfiles do not count. A `package.json` script that selects the separate config of a workspace package, such as `npx oxfmt -c .oxfmtrc.json`, does not keep the root config. The same command in a lint-staged config does, because lint-staged can run it in the root.

The migration also keeps a config that your Git hooks read without naming it. While your [existing hooks](/guide/migrate#git-hook-tools) stay active, an `oxlint` or `oxfmt` command in a hook, in the config of a hook tool, in a lint-staged or nano-staged config, or in a script that one of them starts finds the JSON file on its own.

The same applies to a command that the migration does not rewrite and that has no `-c`. Examples are `npx oxlint`, `pnpm exec oxfmt`, or `vp exec oxlint` in a `package.json` script, and `oxlint` in the `staged` or `run.tasks` commands of the Vite config. The migration keeps the JSON file that such a command finds, and the `oxlint` or `oxfmt` dependency. It does not read shell scripts for these commands. To use the merged settings, write the command as `vp lint` or `vp fmt`, then delete the JSON file and run `vp migrate` again.

`vp lint` and `vp fmt` without `-c` read the Vite config, and a command that still uses a kept JSON file does not see later edits to the Vite config. Update the listed files. Delete the JSON file when no other config `extends` it and no symlink leads to it. If the Vite config already had a `lint` or `fmt` block, the migration did not merge the JSON settings, so merge them manually first. Later `vp migrate --full` runs do not merge a kept JSON file again. If you change the file, they ask you to merge it manually. They recognize the file by a `// vp migrate: merged` comment in the Vite config, so if you delete the file, delete the comment too.

## Oxlint and Oxfmt Configs That Cannot Merge

`vp lint` and `vp fmt` read only the Vite config. If the settings of a package cannot move there, its `package.json` scripts still run `oxlint` or `oxfmt`, and migration keeps the config and the dependency. A package without its own config uses the one of the nearest package above it, or the one in the root. A command after `cd packages/web` uses the config of that package. Migration decides this for each package and each tool, in these cases:

- The Vite config does not export an object that migration can edit, for example `export default createConfig()`.
- The JSON config is invalid, or it `extends` a file that is missing or in `node_modules`.
- Migration [leaves an `oxlint.config.ts` or `oxfmt.config.ts` alone](#oxlint-and-oxfmt-typescript-configs).
- An existing Vite+ project has a config that this run does not merge. For example, `vp migrate --full` merges only the configs in the root, and it leaves a JSON config that a command names with `-c`.

A warning names each config. Move its settings to the `lint` or `fmt` block, delete the file, then run `vp migrate` again. If the Vite config already has its own `lint` or `fmt` block, a JSON config does not keep the tool.

Other steps wait for these settings:

- Migration keeps the current Git hooks if the root keeps a tool or if a package keeps Oxfmt. Run `vp migrate --hooks` after you move the settings.
- Migration keeps ESLint if the root keeps Oxlint, or if it cannot add a `lint` block to the Vite config.
- `vp migrate` and `vp create` do not format the code if a package keeps Oxfmt.

## Pack Configuration

`vp migrate` updates static `pack` objects in `vite.config.*` and exported objects in `tsdown.config.*` for [tsdown 0.23](https://github.com/rolldown/tsdown/releases/tag/v0.23.0). This also runs on existing Vite+ projects without `--full`, including workspace packages. Arrays and direct objects returned by `defineConfig` callbacks are supported. JSON tsdown configs receive the same updates after they merge into `vite.config.ts`.

| Previous option                                                    | Updated option                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `bundle: false`                                                    | `unbundle: true`                                                                      |
| `bundle: true`                                                     | Removed; bundling remains the default                                                 |
| `outExtension`                                                     | `outExtensions`                                                                       |
| `publicDir`                                                        | `copy`                                                                                |
| `removeNodeProtocol: true`                                         | `nodeProtocol: 'strip'`                                                               |
| `injectStyle`                                                      | `css.inject`                                                                          |
| `inlineOnly` / `deps.onlyAllowBundle`                              | `deps.onlyBundle`                                                                     |
| `noExternal`                                                       | `deps.alwaysBundle`                                                                   |
| `skipNodeModulesBundle: true` / `deps.skipNodeModulesBundle: true` | `deps.neverBundle: true`                                                              |
| `dts.tsgo` / `dts.oxc`                                             | Select with `dts.generator`; retain generator option objects and remove boolean flags |
| `dts.cjsReexport`                                                  | Removed; tsdown generates CJS declarations separately                                 |
| `--public-dir` in `tsdown` or `vp pack` scripts                    | `--copy`                                                                              |

Migration checks the project's installed tsdown version before the final dependency install. For Vite+ pack configs, it reads the installed `vite-plus/dist/toolchain.json`. This includes `tsdown.config.*` files that already import `vite-plus/pack` before migration rewrites imports. Standalone tsdown configs use their installed tsdown version. Older Vite+ installations without this manifest retain the legacy defaults. For tsdown 0.23 or later, it does not insert compatibility defaults. For older or unknown versions, it preserves the previous defaults by setting `deps.resolveDepSubpath` to `true` when absent. Enabled ATTW checks receive `profile: 'strict'` when no profile is set. For a standalone tsdown older than 0.16, it also sets [`fixedExtension`](https://tsdown.dev/reference/api/Interface.UserConfig#fixedextension) to `false` in builds for Node.js, so the output keeps its file names. When a workspace root config (with the [`workspace`](/config/pack#workspace) option or built with `-W`) sets another value, migration doesn't add `fixedExtension` to any package below it, because packages built from that root inherit the value. If a package is only built on its own, set `fixedExtension: false` there to keep its file names. If tsdown is not installed, migration cannot detect this, so install dependencies first or set `fixedExtension: false` yourself. A package without a config file needs `vp pack --no-fixed-extension` instead. Explicit values, including `false`, remain unchanged.

The inserted settings include comments with documentation links and instructions for adopting the new defaults. Remove `deps.resolveDepSubpath: true` to [preserve external subpath imports as written](https://tsdown.dev/options/dependencies#deps-resolvedepsubpath). Remove the inserted `attw.profile: 'strict'` to use the new `esm-only` [resolution profile](https://tsdown.dev/options/lint#profiles). This skips `node10` and CommonJS resolution checks. Remove `fixedExtension: false` to always emit `.mjs` and `.cjs` files, and update the paths in `package.json`. Keep a setting if your package requires the previous behavior. Migration does not add these comments to explicit settings.

`noExternal` moves to `deps.alwaysBundle`, preserving matcher expressions, references, and callback methods. Existing `deps.alwaysBundle` values remain unchanged.

When `external` accompanies either `skipNodeModulesBundle` form, static matchers and references to local constants move to `inputOptions.external` before `deps.neverBundle` is set. Constant declarations and references stay intact. This preserves the original matching rules, including external file paths. Unsupported matchers, conflicting `inputOptions`, and declaration-specific dependency rules leave all existing options of that pack object unchanged and produce a manual-migration warning. Of the defaults above, only `fixedExtension` is still added.

The transform does not evaluate configuration code. Objects with spreads, computed keys, or duplicate keys, and plain objects that are exported or passed to `defineConfig` through a variable, require manual review: migration neither updates them nor adds the defaults above. Conflicting old and new options also require manual review. Dynamic boolean selectors remain unchanged. Unrelated Vite and plugin options remain unchanged. Options that a script passes to `build()` remain unchanged too, and migration warns when they include [`skipNodeModulesBundle`](#replace-skipnodemodulesbundle-by-hand). Run `vp pack` after migration to check the result. Node.js requirements, TypeScript module resolution, and programmatic `build()` return values require separate review.

### Replace `skipNodeModulesBundle` by hand

Migration warns about `skipNodeModulesBundle` in scripts that call `build()` and in pack configs that it cannot upgrade. Vite+ ignores this option, so packages from `node_modules` can end up in the output. These options keep the output of `skipNodeModulesBundle: true`:

```ts
await build({
  deps: {
    neverBundle: true,
    resolveDepSubpath: true,
    alwaysBundle: [/^@my-org\/ui(\/|$)/, /^@app\//],
  },
  inputOptions: {
    external: ['cloudflare:workers'],
  },
});
```

- `neverBundle: true` keeps every import that looks like a package name out of the output. List workspace packages and tsconfig `paths` aliases to bundle in `alwaysBundle`. A string matches only that exact import, so use a regular expression to include subpaths.
- If `skipNodeModulesBundle` depends on a condition, keep the condition: `neverBundle: isNode ? (true as const) : []`. Names that you add to `alwaysBundle` need the same condition. Leave out `as const` in JavaScript files.
- If `skipNodeModulesBundle` is `false`, remove it. If the script loads a tsdown config with `neverBundle: true`, use `neverBundle: []` instead, because `undefined` does not override that value.
- `resolveDepSubpath: true` keeps the file extension in subpath imports of packages without `exports`. Node.js cannot load them without it. If the script or the tsdown config it loads already sets `resolveDepSubpath`, keep that value.
- Move names, regular expressions and functions from `external` or an existing `neverBundle` to `inputOptions.external`. Do the same in a tsdown config that the script loads, because `neverBundle` in the script, even `[]`, replaces the one in the config. `inputOptions.external` applies to declaration files too.

Then run the script and compare the output with the previous build.

### TypeScript Go declaration builds

If a package uses TypeScript 5 or 6 and selects `@typescript/native-preview` for declaration builds, run `vp migrate` when you upgrade Vite+. Migration recognizes `pack.dts.generator: 'tsgo'` and the older `dts.tsgo: true` syntax. It installs TypeScript 7.1 or later in the package that supplies the compiler and removes the preview dependency when it finds no other use. Vite+ selects the stable release that its bundled declaration plugin supports, or a beta or release candidate until that stable release exists. The migration report shows the installed version. Packages that share that compiler also get the new `tsc` command. Projects already building declarations with `typescript@7.0` can keep using it.

`vp migrate` in Vite+ 1.10 installed `typescript@7.1.0-beta`, and in Vite+ 1.11 it installed `typescript@7.1.1-rc`. The core of Vite+ 1.12.0 did not accept these prereleases as peers, so npm rejected the install of a project that aliases `vite` to core. Migration upgrades these two exact versions to the stable release in each workspace package, also when a project adopts Vite+ with one of them. A root `overrides.typescript` entry with one of these versions gets the same upgrade, because npm rejects an override that differs from the direct dependency.

Migration keeps TypeScript 6 or older when something needs the classic TypeScript API. This applies to a package that imports that API, a package or direct dependency whose `typescript` peer range excludes the new version, and a config that selects `generator: 'tsc'` with the same compiler. Migration then changes `generator: 'tsgo'` to `generator: 'tsc'`, which builds declarations with the existing compiler, and reports the change. When another package already builds the same config with TypeScript 7, which cannot run `tsc`, migration keeps the config and `@typescript/native-preview` unchanged and reports the conflict. To use `tsgo` later, upgrade `typescript` to 7.1 or later and select `generator: 'tsgo'` again.

Migration reports these configs for review: a config with a dynamic compiler selection or a custom `tsgo.path`, and a config function with statements other than variable declarations and one final `return`. After variable declarations, a returned `defineConfig` call counts as the config helper only when the file imports `defineConfig` from `vite-plus`, `vite`, `vitest/config`, `vite-plus/pack`, or `tsdown`, and no local declaration replaces it. Otherwise, migration reports the config for review. On TypeScript 7.1, `tsgo.path` identifies the API server executable. Migration does not change the compiler of a config that it reports for review, and it also reports each other config that loads the same compiler. When another package builds that config with TypeScript 7, after an upgrade or already before migration, the report asks for TypeScript 7.1 for the reviewed compiler and keeps `generator: 'tsgo'`. When declarations use source maps, set `compilerOptions.declarationMap: true` in the tsconfig. With TypeScript 7, `vp pack` needs it to write declaration maps that point to the TypeScript sources. [Upstream migration notes](https://github.com/rolldown/tsdown/releases/tag/v0.23.5)

#### Without `vp migrate`

If you upgrade Vite+ without `vp migrate`, `vp pack` stops with an error such as this one for a package that still uses `@typescript/native-preview`:

```
The selected TypeScript version does not support tsgo. Install TypeScript 7.1, or set `tsgo.moduleUrl` to a compatible version.
```

Make the same changes as the migration:

1. In the pack config, replace `dts.tsgo: true` with `dts.generator: 'tsgo'`.
2. Find the `typescript` that `vp pack` loads. It is the one that resolves from the installed `vite-plus`. Usually it belongs to the workspace root. With pnpm and with Yarn 2 or later, a package that declares its own `vite-plus` and `typescript` loads its own compiler, also when `vp run` starts its `vp pack`.
3. If nothing needs the classic TypeScript API, upgrade `typescript` in that package to 7.1 or later and keep `generator: 'tsgo'`.
4. If code that imports `typescript`, a tool such as `knip` or TypeDoc, or a library peer range needs TypeScript 6 or older, keep that version and change `generator: 'tsgo'` to `generator: 'tsc'`.
5. Remove `@typescript/native-preview` when no script runs `tsgo` and no code imports the package.
6. When declarations use source maps with `generator: 'tsgo'`, set `compilerOptions.declarationMap: true` in the tsconfig.

To keep TypeScript 6 and still build declarations with `tsgo`, install TypeScript 7.1 or later under a second package name, for example `typescript-next` as an `npm:typescript` alias. Then point `pack.dts.tsgo.moduleUrl` at it:

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    dts: {
      generator: 'tsgo',
      tsgo: { moduleUrl: import.meta.resolve('typescript-next') },
    },
  },
});
```

Both packages install a `tsc` executable, and the package manager can link the one from `typescript-next`. Existing `tsc` scripts then run TypeScript 7. To keep the classic compiler in scripts, run it by path in the package that declares `typescript`, for example `node ./node_modules/typescript/bin/tsc --noEmit`.

## Task Cache Configuration

`vp migrate` moves `env`, `untrackedEnv`, `input`, and `output` from the top level of each task into the task's [`cache`](/config/run#cache) object. It updates static `run.tasks` objects in `vite.config.*`. This also runs on existing Vite+ projects without `--full`, including workspace packages.

| Previous task config | Updated task config                            |
| -------------------- | ---------------------------------------------- |
| No `cache`           | Adds `cache` with the moved settings           |
| `cache: true`        | Replaces `true` with the moved settings        |
| `cache: { ... }`     | Adds the moved settings to the existing object |

```ts
// Before
build: {
  command: 'vp build',
  env: ['NODE_ENV'],
  input: [{ auto: true }, '!dist/**'],
},

// After
build: {
  command: 'vp build',
  cache: {
    env: ['NODE_ENV'],
    input: [{ auto: true }, '!dist/**'],
  },
},
```

Moved settings keep their text and indentation, and the formatting step described in [After the Migration](#after-the-migration) indents them inside `cache`. Comments on their own line above a moved setting, and `//` comments that follow it on the same line, move with it.

The transform does not evaluate configuration code. It leaves a task unchanged and prints a manual-migration warning when the task has:

- spreads, or computed, escaped, or duplicate keys;
- a moved setting written as a method, such as `input() { ... }`;
- a comment between a moved setting and its comma, or after the last setting in `cache`;
- a moved setting that already exists in `cache`;
- a `cache` value other than `true` or an object literal.

It also warns about tasks in a `vite.config.*` object that is not the exported config itself, such as a variable the config refers to or an object passed to `mergeConfig`. Tasks created in other modules, for example by a shared helper function, are not detected. Move their settings by hand; `vp run` lists every task that still needs it.

With `cache: false`, the moved settings would have no effect, so decide whether to remove them or enable caching. On a project that is otherwise up to date, `vp migrate` prints these warnings without running the rest of the migration.

## Dependency Rules

Migration preserves the project's package-manager declaration policy. An
existing `packageManager` or `devEngines.packageManager` field remains the
source of truth, while a project that relies only on its lockfile remains
unpinned. In particular, migration does not turn the package-manager version
used for its own install into a new exact requirement for contributors or CI.
When migration infers an undeclared package manager, it prints a warning and
points to `vp env pin` for projects that want to opt into an explicit pin.

What happens to each toolchain dependency, at a glance:

| Dependency                     | What happens                                                                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vite-plus`                    | Added where the package is migrated; plain ranges re-pinned to the concrete target, directly or through a catalog.                                                          |
| `vite`                         | Existing declarations kept and pointed at the core alias. pnpm packages that use only `vite-plus` need no new `vite` entry (see [Vite and Overrides](#vite-and-overrides)). |
| `vitest`                       | Removed in the common node-mode case because `vite-plus` provides it transitively. Kept or added only when [directly required](#when-vitest-is-directly-required).          |
| `@vitest/*`                    | Directly installed lockstep packages aligned to the bundled Vitest version (see [Vitest Ecosystem Packages](#vitest-ecosystem-packages)).                                   |
| `@voidzero-dev/vite-plus-test` | Removed everywhere: dependencies, overrides, resolutions, and catalog aliases. Imports are rewritten to the current `vite-plus/test*` surface.                              |

Vite+ bundles Oxlint, Oxfmt, tsdown, `@vitest/browser`, and `@vitest/browser-preview`, so migration removes their `devDependencies` entries. It keeps `oxlint` or `oxfmt` when an import of the package remains after the migration, such as `defineConfig` in an `oxlint.config.ts` that migration [left alone](#oxlint-and-oxfmt-typescript-configs), when a lint-staged command that migration keeps runs the tool, when a script or the Vite config has [a command that migration does not rewrite](#references-to-oxlint-and-oxfmt-configs), or when a config of the tool [cannot merge](#oxlint-and-oxfmt-configs-that-cannot-merge). A package that also lists one of them in `dependencies`, `optionalDependencies`, or `peerDependencies` keeps every declaration of it, including the development copy. Such a package publishes or runs the tool, and its consumers may not use Vite+. A tsdown plugin, for example, keeps `tsdown` as a peer and as the devDependency it tests against. Its `tsdown` imports also stay unchanged instead of moving to `vite-plus/pack`. Migration also keeps the catalog entries for these declarations, so a kept `catalog:` reference still resolves. A package also keeps `tsdown` for a command that still runs it after the migration: a script that [passes a config file to it](#package-script-rewrite-rules), a script such as `env NODE_ENV=production tsdown` or `npx tsdown`, a lint-staged command, or a `run` task in the Vite config.

The same rule applies to the tools that migration replaces: ESLint and its plugins, Prettier with its plugins and shareable configs, lint-staged, tsup, tsx, oxnode, and ts-node. A package that keeps tsup also keeps its tsup config and scripts, because migration does not run `tsdown-migrate` there.

Migration also keeps an ESLint or Prettier devDependency that a script or component in the project imports, such as `import { format } from 'prettier'` in a build script. It still deletes the tool's config files, so update code that reads them, such as `new ESLint()`. Prettier can also load a package without an import. If a project file still imports Prettier, migration keeps these packages too:

- plugins that the file can pass to Prettier, such as `plugins: ['@prettier/plugin-xml']`, also if the names come from another module or a JSON file, or from a file that imports this one
- all plugins and shareable configs, if the file imports a shareable config, or if the project uses Prettier 2, which loads installed plugins without a name
- plugins that a Prettier config in a workspace package names, if code reads the config with `resolveConfig()` or `getFileInfo()`
- all plugins and shareable configs, if such a config is a shareable config, JavaScript, or not valid

For Prettier, migration removes `prettier`, `@prettier/*`, `prettier-plugin-*`, `prettier-config-*`, the scoped forms such as `@trivago/prettier-plugin-sort-imports` and `@acme/prettier-config`, and `@types/prettier`. It keeps tools that run Prettier themselves, such as `pretty-quick` and `stylelint-prettier`. When the `"prettier"` field of a workspace package loads the same shared config file as the `"prettier"` field of the root, such as `"prettier": "@acme/prettier-config"`, migration removes that field too. It keeps the field if code can still read the config, as `resolveConfig()` does: a file or a script of that package, a file of another package that names a path in it, or code of the workspace root. Migration converts only the config in the workspace root. If the field loads another file, including another version of the package or a relative path such as `"./prettier.json"`, migration keeps the field and the config package, and reports them.

An ESLint plugin also stays if one of these files loads it in `jsPlugins`, directly, through `imports` in `package.json`, or through a local file that re-exports it:

- the `.oxlintrc.json` in the root;
- an `.oxlintrc.json` or `.oxlintrc.jsonc` in a workspace package, or a config that it extends;
- a source file, such as a `vite.config.ts` with a `lint` block or a shared module with lint settings.

`@oxlint/migrate` removes `extends` from the `.oxlintrc.json` in the root, and migration warns about it. A plugin that only such an extended config names does not stay.

If such a plugin has a required peer dependency on `eslint` or on another ESLint package, that package also stays, and the summary names it. It stays in the package that declares the plugin. If that package does not list it, it stays in the root, or in the other workspace packages if the root does not list it either. Migration reads the peers from the installed plugin. If the plugin is not installed, migration keeps `eslint`.

### Version Selection

- `vite-plus` is pinned to the concrete version of the CLI running the migration, never the `latest` dist-tag.
- The `vite` alias targets `@voidzero-dev/vite-plus-core` from the same Vite+ release.
- A catalog-backed manifest may contain `catalog:` or a named catalog reference. Migration keeps the reference and updates the referenced catalog value to the concrete toolchain target.
- Deliberate protocol pins are preserved: `workspace:`, `file:`, `link:`, `npm:`, `github:`, Git URLs, and HTTP URLs.
- Migration reconciles every workspace package, not only the root manifest. Shared overrides and catalogs stay at the workspace root; dependencies that provide a peer belong in each package that needs them.

### Vite and Overrides

You can use `vite-plus` in a pnpm package without declaring `vite`. The `vite-plus` package includes a `vite` dependency aliased to its core, which provides Vitest's required peer. Migration keeps the workspace override for other Vite consumers but does not add `vite` to a package solely because it uses `vite-plus`.

When a package directly installs Vite+-managed `vitest`, pnpm 11.18.0 and later apply the workspace override to Vitest's auto-installed Vite peer. On older pnpm, migration adds the core alias to `devDependencies.vite` if the package has no `vite` declaration. This lets plugins such as `@cloudflare/vitest-plugin` register tests with the same Vitest runner that `vp test` uses.

Migration uses the resolved pnpm version when available. Otherwise, it uses the same workaround if the declared range allows an older release or the version is unknown. If a later migration removes `vitest`, you can remove `vite` manually once the package no longer uses it.

Migration preserves the package's public `peerDependencies.vite` range. If this is the package's only Vite declaration, pnpm 8 and 9 can leave Vitest without its Vite peer when `auto-install-peers=false`. With automatic peer installation enabled, pnpm 8 can install upstream Vite. In either case, add the workspace's Vite+ core alias to the package's `devDependencies.vite` and keep its public peer range.

Related rules:

- A direct `vite` declaration is never removed merely because a root override exists.
- Plain or stale aliases are normalized; named catalog references are kept.
- VitePress 1 does not support Vite 8, so migration adds an override that keeps Vite 5 for it: `vitepress@1>vite` with pnpm, or `vite` under `vitepress` with npm and Bun. pnpm's `trustPolicy` can reject the last releases of Vite 5. If the install fails for that reason and you trust the release that pnpm names, such as `vite@5.4.21`, allow it with `trustPolicyExclude` (pnpm 10.22 or later) and run `vp install`. The npm and Bun override applies to every VitePress version, so remove it when you upgrade to VitePress 2. Migration only warns with Yarn, with Bun before 1.4.0 (upgrade Bun and migrate again), when an npm project depends on `@vitejs/plugin-vue` 5 itself (upgrade it to 6 and migrate again), and when an npm or Bun workspace also has another major version of VitePress. When only VitePress brings in Vite, Yarn and hoisted Bun or pnpm installs put Vite 5 at the root, so migration [stops](#before-you-migrate) in a project that doesn't use Vite+ yet. Add Vite 7+ to `devDependencies` first.
- When migration sets or removes a package's own pin (`"."`) in an npm or Bun override, child entries such as `overrides.vite.postcss` stay in `package.json`.
- Under pnpm the managed override keys use an explicit `@*` range (`vite@*`, `vitest@*`). pnpm applies an override by replacing the declared spec on every manifest, importer manifests included. A bare key matches any spec, including `catalog:`, and `vp up` then rewrites that reference to a concrete version. The `@*` range keeps the override on the semver ranges that transitive and peer declarations use. It leaves `catalog:` references to the catalog, which already resolves them to Vite+ core. Migration re-keys a project that still holds the bare key, and keeps its named-catalog choice.
- Bun mirrors its core alias as a direct dependency for its peer resolver, and npm browser-provider layouts may need a top-level `vite` edge so nested Vitest packages can resolve `vite`.

### When Vitest Is Directly Required

Migration keeps or adds a package-local `vitest` at the exact bundled version when any of the following is true:

- an installed dependency has a non-optional `vitest` peer, whether exact or a range;
- the package uses Vitest browser mode or an opt-in browser provider;
- source or TypeScript configuration retains an upstream `vitest` reference;
- the package declares `@nuxt/test-utils`; or
- dependency metadata is unavailable and an existing direct `vitest` might be satisfying an unknown required peer.

Detection reads installed peer metadata, so integrations such as `vite-plugin-gherkin` are handled even though their names do not contain `vitest`.

When a package qualifies, migration:

- adds `vitest` to that package, not indiscriminately to every workspace package;
- uses the existing catalog reference when supported, otherwise the exact bundled version; and
- keeps a matching workspace override or resolution so the graph resolves a single Vitest version.

A peer declaration alone does not install Vitest. If a surviving `peerDependencies.vitest` uses a catalog entry that migration will remove, it is resolved to the public peer range first.

### Vitest Ecosystem Packages

Official current `@vitest/*` packages generally publish in lockstep with Vitest. Migration aligns the ones the project directly installs, including `@vitest/coverage-v8`, `@vitest/coverage-istanbul`, `@vitest/ui`, and `@vitest/web-worker`:

- when the package manager supports catalogs, they are referenced through the toolchain catalog: an existing `catalog:` / `catalog:<name>` reference is preserved, a catalog entry is added for any package that lacks one, and each entry is updated to the bundled Vitest version;
- when catalogs are unsupported (npm, a standalone bun project, or a pre-catalog pnpm/Yarn), the concrete bundled version is written instead.

Packages that are **not** aligned:

- `@vitest/eslint-plugin` follows its own version line;
- `@vitest/coverage-c8` stopped at an older release and has no Vitest 4 version; and
- third-party `vitest-*` integrations keep their own compatible versions, though their required Vitest peer may still trigger [direct provisioning](#when-vitest-is-directly-required).

For browser mode, Vite+ bundles the base `@vitest/browser` runtime and `@vitest/browser-preview`. Migration keeps a declaration for either package if a preserved import uses it. For example, an import from `@vitest/browser/context` needs `@vitest/browser`. Otherwise, migration removes these bundled packages from the project's direct dependencies. The Playwright provider stays opt-in. Migration uses the bundled Vitest version for `@vitest/browser-playwright`, through the preferred toolchain catalog or the dependency entry, and installs its `playwright` peer alongside.

Migration detects Playwright usage before it rewrites imports, including legacy `vitest/browser-playwright`, `vitest/browser/providers/playwright`, and `vitest/plugins/browser-playwright` aliases.

`vp migrate` restores removed Vite+ WebDriverIO aliases to `@vitest/browser-webdriverio` and adds `^5.0.0` if the provider is missing. It upgrades older versions, narrows ranges that allow versions below `5.0.0`, updates referenced catalog entries, and removes overrides that force an older provider. Versions and ranges that meet the minimum stay unchanged. Migration ensures the required `webdriverio` peer and adds an `@vitest/browser` override matching bundled Vitest (`resolutions` for Yarn). You manage later community provider upgrades. See [Community WebDriverIO provider](./vitest-v5.md#community-webdriverio-provider).

## Source Rewrite Rules

Migration skips Vite and Vitest import rewrites in files where the root lint
config disables `vite-plus/prefer-vite-plus-imports`. If a template outside the
workspace relies on an ancestor's dependency for a preserved Vitest import,
migration keeps that declaration. See [Keeping upstream imports in templates and examples](./migrate.md#keeping-upstream-imports-in-templates-and-examples).

### `vite` Imports

`vite` and `vite/*` imports are rewritten to `vite-plus` **only in config entry files**: `vite.config.*` and `vitest.config.*`. Every other file keeps its `vite` imports, for two reasons:

- `vite-plus` is not a guaranteed superset of Vite's exposed surface. It owns only `defineConfig`, `defineProject`, `lazyPlugins`, and `resolveConfigFromFile`, so rewriting a pass-through symbol such as `createBuilder` or `loadConfigFromFile` (including in `typeof import('vite')` type positions) can break.
- An unrewritten `vite` import still resolves through the `@voidzero-dev/vite-plus-core` alias in a Vite+ project.

Plugin packages (an unscoped name starting with `vite-plugin-` or `unplugin-`, or `vite` in `peerDependencies`/`dependencies`) skip the rewrite even in config files. Only the `vite` specifier is in scope for this rule.

`vite/rolldown` and `vite/rolldown/*` are never rewritten, because `vite-plus` does not export those subpaths; they keep resolving through the core alias.

`declare module 'vite'` augmentations are rewritten only in `vite.config.*` and `vitest.config.*` and preserved elsewhere. Outside those files, the `vite` alias still leads them to `@voidzero-dev/vite-plus-core`, whose `UserConfig` types `defineConfig` from `vite-plus`. Write `declare module 'vite-plus'` by hand to extend `vite-plus`'s own API.

### `vitest` and Browser Imports

- Ordinary `vitest` imports are rewritten to `vite-plus/test`, and `vitest/config` to `vite-plus`. This includes `import type V = require('vitest')` and, in JavaScript files, JSDoc types such as `import('vitest').TestContext`. Other `vitest/*` subpaths follow the explicit entry-point map (identical to the table in [Vitest entry points](./vitest-v5.md#entry-points-and-packages)): `vitest/reporters` and `vitest/coverage` → `vite-plus/test/node`, `vitest/environments` and `vitest/snapshot` → `vite-plus/test/runtime`, `vitest/mocker` → `vite-plus/test/mocker`, and `@vitest/browser` subpaths → `vite-plus/test/browser*`. Legacy shims `vite-plus/test/reporters`, `vite-plus/test/coverage`, `vite-plus/test/environments`, and `vite-plus/test/snapshot` also map to `/test/node` and `/test/runtime` respectively.
- `declare module 'vitest'`, `'vitest/node'`, and `'vitest/browser'` move to the `vite-plus/test*` entry that the imports use, so custom matchers and context types apply to the API from that entry. TypeScript applies such a declaration only when the program also imports the module. If a file does not import the entry that it declares, migration adds a type import such as `import type {} from 'vite-plus/test'`.
- A package with `vitest` in `dependencies` or `peerDependencies` keeps its `vitest` imports and declarations. List `vitest` there before you migrate a package that publishes custom matchers for projects without Vite+.
- Legacy Playwright and WebdriverIO provider imports are detected before this rewrite so their optional provider dependencies are not lost.
- Scoped `@vitest/browser*` imports are rewritten to the corresponding `vite-plus/test/browser*` exports, provisioning opt-in providers when needed.
- Existing `vite-plus/test*` imports are left unchanged.

### Oxlint JS Plugin Imports

Vite+ bundles Oxlint, so the migration removes a standalone `oxlint` dependency that no import needs. Your own Oxlint JS plugins import the authoring API by name. That import stops resolving when the dependency goes away. `vp lint` then fails to load the plugin.

The migration repoints those imports at Vite+:

- It rewrites `@oxlint/plugins` to `vite-plus/lint/plugins`.
- It rewrites `oxlint/plugins-dev` to `vite-plus/lint/plugins-dev`.
- It rewrites `oxlint` to `vite-plus/lint/plugins` when the import names a binding from the authoring API, such as `defineRule`, `definePlugin`, or `Context`. Older Oxlint releases exposed that API from the main entry. It now lives in `@oxlint/plugins`.

An import through Vite+ always matches the version of Oxlint that Vite+ bundles. You pin no second package. The import also resolves from any package that already depends on `vite-plus`.

The migration leaves three forms alone and keeps the `oxlint` development dependency that they resolve against:

- `oxlint` imports that name only the config surface, such as `defineConfig`, `OxlintConfig`, or `OxlintOverride`.
- Default and namespace `oxlint` imports. They name no binding, so the migration cannot tell the two surfaces apart.
- Bare side-effect `oxlint` imports, for the same reason.

The migration also skips a package that declares `oxlint` or `@oxlint/plugins` in `dependencies`, `optionalDependencies`, or `peerDependencies`. These dependencies can supply a published Oxlint plugin. Its consumers may not run Vite+.

The cleanup retains a development dependency on `@oxlint/plugins` when source, package import aliases, or built plugins still reference it. This includes ignored output in directories such as `dist`, `build`, and `out`.

### Oxlint JS Plugin Rules

Oxlint does not start if a rule names a plugin that it cannot find. The migration removes these references when it moves an Oxlint config into `vite.config.ts`, and it prints a warning with the removed names:

- It removes a package name in `jsPlugins` if no `package.json` in the workspace lists the package outside `peerDependencies`, and the rules of that package. For a specifier such as `#lint`, it checks the package or file that `imports` in `package.json` names. It does not check entries in the `{ name, specifier }` form.
- It keeps a workspace package that the package manager links or that Oxlint can resolve. npm, Yarn, and Bun link all workspace packages. pnpm and isolated installs of Bun link only the packages that a `package.json` lists. If a Bun project has no `node_modules`, the migration assumes an isolated install.
- It keeps the package that contains the config if the `package.json` of the package has `exports`.
- In a config with `extends`, it also keeps a package that is only in `node_modules`. It checks each file on its own, and it checks the `jsPlugins` of a file that other configs extend only if the file is the `.oxlintrc.json` in the workspace root.
- It removes a rule when no `jsPlugins` entry can provide it. A disabled rule goes without a warning, because its removal changes nothing.

Oxlint takes the name of a plugin from the plugin code, so the package name or file path does not always show it. `@e18e/eslint-plugin`, for example, provides the `e18e/*` rules. The migration reads a literal `meta.name` from a local plugin file, also if the file re-exports the plugin from another file, and it does not run the file. If the name of an entry is not certain and matches none of the configured rules, the migration keeps the rules that it cannot assign to an entry. An entry in the `{ name, specifier }` form provides only the rules under its name. A plugin in one override also counts for the rules in the base config and in other overrides, because Oxlint loads all plugins before it reads the rules.

### esbuild Minification

Vite 8 no longer installs esbuild, so `build.minify: 'esbuild'` and `build.cssMinify: 'esbuild'` fail the build after the upgrade. Migration finds these values in `vite.config.*`, at the top level and under `environments.<name>.build`, and asks what to do:

- **Switch** (the default, and the only choice with `--no-interactive`): migration sets each value to `true`. Vite 8 then minifies JavaScript with Oxc and CSS with Lightning CSS.
- **Keep esbuild**: migration adds `esbuild` to `devDependencies` and leaves the config unchanged.

The built-in minifiers do not read the esbuild minify settings in the `esbuild` option. Oxc ignores settings such as `esbuild.drop` and `esbuild.pure`, and Lightning CSS ignores `esbuild.charset` and `esbuild.legalComments`. When the switch changes the minifier of a build that uses them, migration names each one in a warning. This covers a project that imports the switched config from another package, a config where another environment keeps esbuild, and settings that a plugin adds only while esbuild minifies. The warning names the switched values to set again if you keep esbuild. Port the JavaScript settings to `build.rolldownOptions.output.minify`, check the CSS output, or keep esbuild. `esbuild.supported` stops esbuild from emitting the syntax that it disables. Oxc lowers syntax for `build.target` instead, so set the target in place of that setting. esbuild adds `esbuild.banner` and `esbuild.footer` to each chunk after it minifies the chunk, so set `build.rolldownOptions.output.postBanner` and `postFooter` in their place. After the switch, Vite applies `esbuild.define` only to TypeScript and JSX modules, so set the top-level `define` option in its place. A setting counts when the config or a plugin supplies it, also when its value matches a Vite default such as `legalComments: 'none'`.

Migration does not edit a project that declares `esbuild` in its own `package.json` or in the workspace root, because its build still works. If such a project imports a config that migration switched, it still gets the settings warning. Migration edits only literal values that it can read without running the config. It makes these edits after the steps that can stop the migration, such as an inline tsup config, so a re-run still finds the values. It resolves each Vite config before and after the switch and compares the minifier of each environment. It switches the values in every workspace package before it resolves any config again, because one config can import another.

After the switch, migration resolves each config as `vp build` does, in production mode. When the resolved config still selects esbuild through another value, such as a ternary on `mode`, a helper that returns the build options, or `build` options that an environment inherits, migration warns and leaves the value for you to change. Migration reads the value that each environment uses, so a top-level value that every environment overrides gets no warning. The warning names `build.minify`, or an environment path such as `environments.client.build.minify` when only that environment selects esbuild. When a script in `package.json` runs `vite build --ssr`, migration also resolves the config as that build does, in a separate process, and checks the SSR environment that the build creates.

### What Is Never Rewritten

- `declare module '@vitest/browser*'` and declarations of other `vitest/*` entries, such as `declare module 'vitest/config'`, keep their module names.
- `declare module 'vitest'`, `'vitest/node'`, and `'vitest/browser'` keep their module names in these cases:
  - Packages with `vitest` in `dependencies` or `peerDependencies`. Their imports stay too.
  - Declarations for tests that still use the `vitest` types. See [Declarations That Tests Still Use](#declarations-that-tests-still-use).
  - Files without an `import` or `export`. There, the declaration can replace the whole module instead of adding to it.
- References that stay behind, such as `compilerOptions.types`, `require.resolve`, `import.meta.resolve`, and `vitest/package.json`, require package-local Vitest (see [When Vitest Is Directly Required](#when-vitest-is-directly-required)).
- In a package that declares `@nuxt/test-utils`, every `vitest` and `vitest/*` module specifier is preserved package-wide: the Nuxt transform requires the upstream identity and can otherwise inject a duplicate `vi` import. This exception does not apply to sibling packages or to scoped `@vitest/browser*` imports.

The `prefer-vite-plus-imports` lint rule follows the same Nuxt exception, so lint autofix preserves these imports too.

#### Declarations That Tests Still Use

pnpm can install the same version of Vitest twice, one copy for each set of peer dependencies. Types that you declare for `vitest` may then be missing on imports from `vite-plus/test`, and type checking reports errors such as `TS2339` or `TS2664`. So a declaration must name the module that the tests take their types from.

A test still takes its types from `vitest` in these cases:

- It uses globals such as `expect`, and a TypeScript config that covers the test lists `vitest` types, such as `"types": ["vitest/globals"]`. Migration follows `extends` and `references`, so the config can be in the workspace root and can have any name.
- Migration keeps its `vitest` import, for example because an override disables `vite-plus/prefer-vite-plus-imports` for the file.

The declaration stays if such a test is in the same package or the same TypeScript project, or in a package that depends on the package with the declaration. Other declarations move, also in a package that lists `vitest/globals` but whose tests import the API.

If a declaration stays but other tests import `vite-plus/test`, migration prints a warning that names a file of each kind. Use the same entry in all of these tests, or declare the types for both modules.

To move a declaration that stays for the globals, replace the `types` entry with `vite-plus/test/globals`, change the declaration to `declare module 'vite-plus/test'`, and add `import 'vite-plus/test'` to that file if it is missing. Check for [other uses that require Vitest](#when-vitest-is-directly-required) before you remove the `vitest` dependency.

## Package Script Rewrite Rules

Migration rewrites commands provided by the Vite+ toolchain in `package.json` scripts while preserving their arguments:

| Before        | After                                        |
| ------------- | -------------------------------------------- |
| `vite`        | `vp dev`, or the matching `vp` subcommand    |
| `vitest`      | `vp test`                                    |
| `oxlint`      | `vp lint`                                    |
| `oxfmt`       | `vp fmt`                                     |
| `tsdown`      | `vp pack`                                    |
| `lint-staged` | `vp staged`                                  |
| `eslint`      | `vp lint`, when its optional migration runs  |
| `prettier`    | `vp fmt`, when its optional migration runs   |
| `tsup`        | `vp pack`, when its optional migration runs  |
| `tsx`         | `vpx`, when its optional migration runs      |
| `oxnode`      | `vpx`, when its optional migration runs      |
| `ts-node`     | `vpx`, for supported transpile-only commands |

In a workspace root, `vp dev`, `vp build`, and `vp preview` without arguments choose where to run:

1. If the Vite config sets [`defaultPackage`](/config/#defaultpackage), they run there, even if the root is an app too.
2. Otherwise, they run in the root if the workspace has no other packages, if the root has an `index.html`, or if its Vite config directly declares `root`, `build`, `input`, `environments`, or `appType`.
3. Otherwise, they [pick a package](/guide/monorepo#running-at-the-workspace-root) or, in CI, stop with an error. This also happens if only a plugin, such as SvelteKit's, makes the root an app.

`vite` always runs in the root. In cases 1 and 3, migration therefore turns `vite` into `vp -C . dev`, `vite build` into `vp -C . build`, and `vite preview` into `vp -C . preview`. To check the result, run the script or `vp -C . build`, because `vp build` can build another package. A command with arguments always runs in the root, so `vite --port 3000` becomes `vp dev --port 3000`.

Migration leaves existing `vp` commands alone. If the root is your app, change them yourself, or set `defaultPackage` to `'.'`.

Migration keeps a `prettier` command that prints formatted code to a pipe or a file, such as `prettier a.json > b.json`, because `vp fmt` writes to the source files instead. A command with `--stdin-filepath` is rewritten, unless it also has `--check` or `--list-different`. With `--write`, Prettier formats the files even if the command also has `--check` or `--list-different`, so migration removes these two options. It keeps the command if `--write --list-different` sends the names of the changed files to a pipe or a file.

Without a path, `prettier --write` formats nothing, but `vp fmt` formats the whole project. Migration therefore keeps a script with `--write` if it can get no path: all paths come from the caller, as in `prettier --write`, or from a variable or a command that can be empty, as in `prettier --write $(git diff --cached --name-only)`. A pattern that starts with `!` does not count as a path. Lint-staged rules always get file names, so migration rewrites them.

`vp fmt` has no command-line options for the code style. Migration removes an option such as `--no-semi` if the converted `fmt` settings have the same value, and otherwise keeps the `prettier` command. It removes `--parser` only if Oxfmt uses the same parser for all files of the command, such as `--parser typescript "src/**/*.ts"`. It also keeps a command with `--no-config` or with `--config` for a file other than the converted one, and a rule in the `.lintstagedrc` or `.lintstagedrc.json` of a workspace package that has its own Prettier config.

`vp lint` and `vp fmt` fail if they ignore every file that they get. ESLint and Prettier don't, so a commit that only changes ignored files would fail after the migration. Migration adds `--no-error-on-unmatched-pattern` to each `eslint` or `prettier` command that it converts in a lint-staged rule. In scripts, it only converts `--no-warn-ignored` and `--ignore-unknown` to this option, because the option also hides a wrong path. If a lint-staged rule runs a script, such as `npm run lint:fix`, add the option to the script yourself.

A lint-staged rule can name a file type that Oxlint or Oxfmt does not support, such as `*.{ts,wxs}` for `prettier` or `*.{ts,json}` for `eslint`. With this option, the rule would pass without a check of these files, so migration keeps the `prettier` or `eslint` command of the rule. It still converts an `eslint` command if your ESLint config does not cover the file type.

Migration keeps `prettier` or `eslint` and its config for the commands that stay, and the report lists them.

This includes a `prettier` or `eslint` command that a package manager starts, such as `npx prettier` or `pnpm exec eslint`, because migration does not rewrite it. `bunx` is the exception. To use Oxfmt or Oxlint there too, write the command as `vp fmt` or `vp lint`, then remove the old tool and its config.

If ESLint stays, migration adds a comment such as `// vp migrate: merged eslint.config.js.` to the Vite config. Later runs then do not convert the ESLint config again. Delete the comment to convert it again.

`vp pack` has no `--config` option. When a `tsdown` command names the default config file, `tsdown.config.*`, the first migration of a project removes `-c` or `--config` and uses `vp pack`. Every `package.json` script command that still has the option keeps running `tsdown`, even when another command in the same script moves to `vp pack`, and the package keeps its `tsdown` devDependency. This happens when a command names another config file, is inside a quoted string, or runs behind `env`, `pnpm exec`, or `npx`.

For commands launched through `bunx`, migration preserves `bunx` and its `--bun` flag (keeping the user's chosen runtime) and rewrites only the managed command. tsx is the exception: `bunx tsx` becomes `vpx`, and `bunx --bun tsx` keeps tsx (see [tsx to `vpx`](#tsx-to-vpx)). This also works when `bunx` follows a command-launcher delimiter such as `run` or `--`:

| Before                                                  | After                                                    |
| ------------------------------------------------------- | -------------------------------------------------------- |
| `bunx --bun vite build`                                 | `bunx --bun vp build`                                    |
| `bunx --bun vitest run`                                 | `bunx --bun vp test run`                                 |
| `portless --tailscale run bunx --bun vite`              | `portless --tailscale run bunx --bun vp dev`             |
| `dotenv -e .env.test -- bunx --bun oxlint --type-aware` | `dotenv -e .env.test -- bunx --bun vp lint --type-aware` |

Vite+ has no `vite` command, so in `package.json` scripts, migration also rewrites `vite` when `pnpm` or `yarn` starts it:

| Before                                          | After                                         |
| ----------------------------------------------- | --------------------------------------------- |
| `pnpm vite`                                     | `pnpm vp dev`                                 |
| `cross-env NODE_ENV=production pnpm vite build` | `cross-env NODE_ENV=production pnpm vp build` |
| `pnpm --filter app exec vite build`             | `pnpm --filter app exec vp build`             |
| `yarn run vite preview`                         | `yarn run vp preview`                         |

`pnpm vite`, `yarn vite`, and `yarn run vite` stay if the package has a script named `previte` or `postvite`, or a script named `vite` with another command than `vite`, because the package manager runs these scripts. `pnpm` and `yarn` commands inside such a `vite` script stay too. The three forms also stay if the package has a script named `vp`, because the package manager would run it after the rewrite.

Migration also keeps:

- a command after `cd` or a sourced file, or behind `pnpm -C` or `pnpm --dir`, because the other folder can be a separate project that still has Vite
- a command behind `pnpm -w`, because `vp` can need `-C .` in the workspace root
- `pnpm` with options but without `exec`, such as `pnpm --filter app vite build`, because it can run a script of `app`
- a script with other shell syntax than `&&`, `||`, and `;`, such as a variable, a pipe, or a redirection
- a command with a wildcard or a brace outside quotes between `pnpm` and `vite`, such as `pnpm --filter ./apps/* exec vite build`
- a command with a `--` after `vite`

Unrelated `bunx` commands and other package-executor forms, such as `yarn exec vite`, remain unchanged.

When migration looks for tsx, oxnode, and ts-node uses to migrate, and when it rewrites their shebangs, it skips directories that `.gitignore` excludes, such as a vendored `bower_components`. It still reads them before it removes a runner's devDependency, because ignored files such as build output can load the runner.

### tsx to `vpx`

When a `package.json` script, a lint-staged task, or a `#!/usr/bin/env tsx` shebang runs [tsx](https://tsx.is), migration offers to move it to [`vpx`](/guide/vpx), Vite+'s TypeScript script runner. It rewrites scripts and lint-staged tasks in `package.json` and JSON lint-staged files, and `#!/usr/bin/env tsx` shebangs in script files:

| Before                                                                     | After                                              |
| -------------------------------------------------------------------------- | -------------------------------------------------- |
| `tsx src/seed.ts --rows 10`                                                | `vpx src/seed.ts --rows 10`                        |
| `tsx watch --include "*.json" src/a.ts`                                    | `vpx --watch --include "*.json" src/a.ts`          |
| `npx tsx a.ts`, `pnpm exec tsx a.ts`, `pnpm dlx tsx a.ts`, `bunx tsx a.ts` | `vpx a.ts`                                         |
| `node --import tsx ./a.ts`                                                 | `node --import vite-plus/register ./a.ts`          |
| `node --import=tsx --test`                                                 | `node --import=vite-plus/register --test`          |
| `NODE_OPTIONS='--import tsx' mocha`                                        | `NODE_OPTIONS='--import vite-plus/register' mocha` |
| `cross-env NODE_ENV=dev tsx a.ts`                                          | `cross-env NODE_ENV=dev vpx a.ts`                  |
| `concurrently "tsx watch a.ts" "vp dev"`                                   | `concurrently "vpx --watch a.ts" "vp dev"`         |

`tsx watch` becomes `vpx --watch`, never `vpx watch`, which runs the npm package `watch`. Node.js options and tsx watch options keep their order, and `--no-cache` is dropped. A quoted command is rewritten only for programs that run it, such as `concurrently`, `nodemon --exec`, `sh -c`, and `cross-env-shell`; a quoted argument of other programs, as in `echo "tsx a.ts"`, is data. `vpx` needs the same Node.js versions as Vite+ itself, and migration already upgrades incompatible runtime pins to them (see [Vitest 5](/guide/vitest-v5)).

The plain `node --import tsx` and `node --import=tsx` forms keep Node.js, its options, wrappers, and arguments. They use [`vite-plus/register`](/guide/vpx#using-node-js-directly), so Node.js retains its eval, test discovery, and native watch behavior. Literal `NODE_OPTIONS` assignments also migrate, including assignments through `cross-env` and known command launchers. `vite-plus/register` accepts `TSX_TSCONFIG_PATH` as a fallback. Assignments that also load a legacy tsx hook, or reach a command that still needs tsx, stay unchanged.

For the tsx executable and legacy loader forms such as `--loader tsx/esm` and `-r tsx/cjs`, migration keeps the existing `vpx` rules. It keeps tsx, with a warning, for `--eval`, `--print`, or `--check`, the REPL, `--test` without files or in watch mode, an entry without a file extension, or commands that load tsx through `NODE_OPTIONS`. Commands with pipes, variables, or subshells also stay unchanged. `vpx` accepts `TSX_TSCONFIG_PATH` as a fallback too; an explicit `--tsconfig` takes priority.

Both migration paths read the scripts a command names, including local `--require` and `--import` modules. They keep tsx when a script does not exist yet, as when an earlier command generates it, or when the Vite+ loader would fail on it:

- a `.cts` or `.cjs` file with `import` or `export`
- in a package without `"type": "module"`, a file that mixes `import` with `__dirname`, `__filename`, `require()`, or `module.exports`
- in a package without `"type": "module"`, a `.ts` or `.tsx` file that uses one of those CommonJS globals when its tsconfig `module` is `es2015`, `es2020`, `es2022`, or `esnext`
- an `.mts` file, or a `.ts`, `.tsx`, or `.jsx` file in a `"type": "module"` package, that uses `module`, `exports`, or `export =`, and has no other `export` and no `import.meta`

The rules also apply to the project files that a script loads with `import`, `export ... from`, `import()`, or `require()`, and to the files that those load. Migration finds them as the loader does: `config.ts` for `require('./config')`, `helper.cts` for `./helper.cjs`, and the file behind a package.json `imports` entry such as `#config`, a self-reference, a tsconfig `paths` alias, or a workspace package. For package.json entries, it uses the `--conditions` of the command. When `vpx` compiles an import to `require()` (see [CommonJS Packages](/guide/vpx#commonjs-packages)), it checks the files for both the `import` and the `require` condition, because Node.js 22.18.0 to 22.22.2 keep the import. It does not follow an import that has only types or that the compiler removes because the code does not use it.

`require()` changes two rules for the file that it loads, and for a `--require` module: the second rule applies in every package, and the third rule applies only when the file imports or exports a type. tsx also compiles an `.mts` or `.mjs` file, or a file of a `"type": "module"` package, to CommonJS when a CommonJS script imports it with a static `import`, so migration keeps tsx when such a file uses a CommonJS global.

Migration also keeps tsx when a file that `vpx` runs as an ES module imports a name that Node.js does not find, because tsx compiles that import to `require()`, for which a missing name is `undefined`:

- a named import or re-export from a CommonJS module in which Node.js does not find the name, such as `import { groupBy } from 'lodash'`
- a property that the file reads from `import * as _` of such a module
- `export { Options } from './types'`, or an import that the file exports again, when `Options` is only a type
- a name that the other file does not export

The warning names the file, the import, and the fix. For this rule, migration also reads the entry file of an installed package, with the lexer that Node.js uses for CommonJS, and the files that it re-exports. It rewrites the command when it cannot find or read the other module, as for a package that is not installed. It does not see a namespace that the code passes on as a value, or a property with a computed name.

A statement that has only types, such as `import type` or `export interface`, does not count as `import` or `export` in the first two rules, except for the second rule in a required `.mts` file or a required file of a `"type": "module"` package. This check skips globs and scripts after a `cd` or another shell state change, and reads installed files in `node_modules` only for the names that they export. It does not look for other compiler differences, such as the default JSX runtime. It also does not warn when a file gets another tsconfig under `vpx`, or when a `--tsconfig` that it keeps applies to more files than under tsx. Both can change decorators between legacy and standard ones. A decorator can then get other arguments without an error, and `vpx` rejects parameter decorators when `experimentalDecorators` is disabled. See [Coming from tsx](/guide/vpx#coming-from-tsx) for the other limitations. A package that lists tsx in `dependencies`, `optionalDependencies`, or `peerDependencies` keeps it too, since the replacement comes from the `vite-plus` devDependency.

Migration removes the `tsx` devDependency only when nothing uses tsx anymore: no kept script, no import of `tsx` or its subpaths such as `tsx/esm/api` (in source, build output, or a `package.json` `imports` alias), no shebang, no tool setting such as `--import=tsx` in `package.json` or a JSON or JavaScript config, and no tsx command in CI workflows, git hooks, or shell scripts. The root's dependency stays while any workspace package still uses tsx, and a package's dependency stays while a nested package under it does, or while a kept command of another package can run tsx there, such as `pnpm --filter app exec tsx seed.ts`. When tsx stays, the warning names what still uses it.

Tool configurations and source files need manual edits. For example, change `nodeArguments: ['--import=tsx']` to `nodeArguments: ['--import=vite-plus/register']`, or Mocha's `"import": "tsx"` setting to `"import": "vite-plus/register"`. Keep tsx if the project uses its programmatic APIs.

See [Coming from tsx](/guide/vpx#coming-from-tsx) for the other differences.

### oxnode to `vpx`

Migration offers to replace `oxnode`, the command from `@oxc-node/cli`, with `vpx`. It rewrites `package.json` scripts, lint-staged tasks in `package.json` and JSON files, and `#!/usr/bin/env oxnode` shebangs. Node.js preload shebangs such as `#!/usr/bin/env -S node --import @oxc-node/core/register` keep Node.js and use `vite-plus/register`, including in extensionless scripts. The migration preserves the shebang's `env` syntax, flags, and relative paths. On a project that already uses Vite+, run `vp migrate --full` to include this migration.

| Before                                                    | After                                                |
| --------------------------------------------------------- | ---------------------------------------------------- |
| `oxnode ./scripts/seed.ts`                                | `vpx ./scripts/seed.ts`                              |
| `oxnode -C dev ./build.ts`                                | `vpx -C dev ./build.ts`                              |
| `oxnode watch --include "config/*.json" ./server.ts`      | `vpx --watch --include "config/*.json" ./server.ts`  |
| `node --import @oxc-node/core/register ./scripts/seed.ts` | `node --import vite-plus/register ./scripts/seed.ts` |
| `NODE_OPTIONS='--import @oxc-node/core/register' mocha`   | `NODE_OPTIONS='--import vite-plus/register' mocha`   |

The `node --import @oxc-node/core/register` and `register.mjs` forms keep Node.js, its wrappers, arguments, and native watch, eval, and test modes. Literal `NODE_OPTIONS` assignments also use the public preload. Commands that use the `oxnode` executable follow the `vpx` rules instead: `oxnode --watch` stays unchanged because it starts Node.js's watcher, while `oxnode watch` and `vpx --watch` use oxc-node's watcher.

Commands that explicitly set `OXC_TRANSFORM_ALL` to anything other than `typescript` stay unchanged. Nonempty `VP_SCRIPT_TSCONFIG` and `TSX_TSCONFIG_PATH` assignments also stay unchanged because they would change config selection. Commands that read an environment file stay unchanged because it can select a different transform mode. Migration checks the named script and local preloads for standalone oxc-node API usage, which would configure a different loader after migration; it does not follow their imports.

Custom asynchronous `--loader` and `--experimental-loader` hooks stay in their original order when the register import changes. This supports project loaders for resolution and assets alongside the Vite+ TypeScript loader. It does not establish compatibility with a second TypeScript transformer or arbitrary synchronous `module.registerHooks()` chains.

Direct `oxnode` commands and Node.js preload commands stay unchanged when an additional `--require` or `--import` can change loader settings. Node.js commands also stay unchanged when inline code still calls standalone oxc-node APIs. Migration checks explicit local shebang loaders relative to the owning package for standalone API references, without following their imports. It leaves the paths unchanged: at runtime, relative loader paths use the caller's working directory, not the script's directory.

The `@oxc-node/cli` and `@oxc-node/core` development dependencies are removed only when no remaining use needs them. Loader references, API imports, CI commands, hooks, and shell scripts can keep these dependencies installed. Migration also checks files named by `--env-file` and `--env-file-if-exists`, regardless of their filename. If it cannot resolve or read an environment file, it keeps the dependencies for manual review. Runtime and peer dependencies stay in place.

### ts-node to `vpx`

Migration offers to replace supported ts-node commands with `vpx` only when type-checking is explicitly disabled. Plain `ts-node` type-checks before execution; `vpx` does not. Commands that still type-check stay unchanged with a warning, even when another option enables transpile-only mode.

| Before                                                                            | After                                                               |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `ts-node --transpileOnly ./scripts/seed.ts`                                       | `vpx ./scripts/seed.ts`                                             |
| `ts-node -T -P tsconfig.scripts.json ./scripts/seed.ts`                           | `vpx --tsconfig=tsconfig.scripts.json ./scripts/seed.ts`            |
| `ts-node-transpile-only ./scripts/seed.ts`                                        | `vpx ./scripts/seed.ts`                                             |
| `node -r ts-node/register/transpile-only ./scripts/seed.ts`                       | `node --import vite-plus/register ./scripts/seed.ts`                |
| `node --loader ts-node/esm/transpile-only ./scripts/seed.ts`                      | `node --import vite-plus/register ./scripts/seed.ts`                |
| `NODE_OPTIONS='--require ts-node/register/transpile-only' node ./scripts/seed.ts` | `NODE_OPTIONS='--import vite-plus/register' node ./scripts/seed.ts` |

The migration also reads `transpileOnly` and `typeCheck` from local JSONC tsconfig files, local `extends` chains, and literal `TS_NODE_TRANSPILE_ONLY` / `TS_NODE_TYPE_CHECK` assignments. `-P`, `--project`, and `TS_NODE_PROJECT` select the configuration. A directory passed to `-P` or `--project` resolves to its `tsconfig.json`; a directory in `TS_NODE_PROJECT` stays unchanged. When ts-node discovers a config implicitly, migration pins that file with `--tsconfig` so `vpx` uses it for the whole run. `ts-node-esm` and `--esm` are supported when type-checking is disabled.

If an existing config and its local `extends` chain omit both `target` and `useDefineForClassFields`, the command stays unchanged with a warning. ts-node defaults to assignment semantics for class fields in this case, while `vpx` defaults to define semantics. Set `compilerOptions.useDefineForClassFields` to `false` to preserve assignment semantics before migrating.

Supported Node.js preload commands keep Node.js and replace both the old loader option and module with `--import vite-plus/register`. Literal `NODE_OPTIONS` assignments also migrate when they reach a known `node` command and pass the same checks. An existing `TS_NODE_PROJECT` file selection stays in place. A preload that needs an implicit config pinned stays unchanged: set `TS_NODE_PROJECT` to the config file before migration, because Node.js cannot take `--tsconfig`.

Preloads also stay unchanged when the working directory has no config but the entry file would discover a different one. Migration does not scan imported modules for additional config files.

Custom compilers, transpilers, SWC, ts-node compiler overrides, unsupported configuration inheritance, eval, and REPL usage stay unchanged. Environment files, Node.js config files, additional preloads, and unsupported `NODE_OPTIONS` assignments also keep the original command because they can change ts-node settings before registration. Nonempty `VP_SCRIPT_TSCONFIG`, `TSX_TSCONFIG_PATH`, or `OXC_TSCONFIG_PATH` assignments stay unchanged because they would select a different config. Migration checks named scripts, and the project files they load with `import` or `require()`, for known module incompatibilities, which include the names that Node.js does not find (see [tsx to `vpx`](#tsx-to-vpx)). Migrated scripts use the [tsconfig and module rules of `vpx`](/guide/vpx#tsconfig).

Entries with static imports or re-exports of CommonJS values also stay unchanged. This includes named, namespace, and default bindings, `.js` files in CommonJS packages, and package entry points. Migration checks both import and require resolution without executing dependencies. Unresolved targets and targets that differ between these modes stay unchanged for manual review. Even `esModuleInterop: true` can unwrap a CommonJS `__esModule.default` value differently from Node.js, so that setting alone does not make a default import safe. Type-only imports and exports, imports used only for side effects, checked ES module targets, and named Node.js built-in bindings do not trigger this check.

As with oxnode, migration rewrites package scripts, JSON lint-staged tasks, and supported env shebangs. Shebangs that need a pinned config stay unchanged because the config path depends on the caller's working directory. Existing Vite+ projects use `vp migrate --full`. The `ts-node` development dependency is removed only when no remaining command, loader, API import, or config reference needs it. Runtime and peer dependencies remain, and `typescript` is not removed.

## varlock Rules

The varlock support in Vite+ is experimental (see [Env Files](/guide/dotenv)). A package can use [varlock](https://varlock.dev) through its Vite integration: `@varlock/vite-integration` is in `package.json`, or `vite.config.*` or `vitest.config.*` imports it. Migration then offers to move the setup to Vite+, which adds the integration for `.env.schema` itself. The prompt defaults to yes, and `--no-interactive` migrates without asking. A project that already uses Vite+ needs `vp migrate --full` for this step. Migration:

- Removes the `varlockVitePlugin()` calls from the `plugins` list of the config, and their import when nothing else uses it. A call can also be in a nested list, or in the list of `lazyPlugins(() => [...])`. A `plugins` property with no plugin left goes too, unless the list has comments.
- Moves the options of the calls when `ssrInjectMode` is their only option, such as `varlockVitePlugin({ ssrInjectMode: 'resolved-env' })`, to [`dotenv.ssrInjectMode`](/config/dotenv#ssrinjectmode).
- Puts `import 'varlock/auto-load'` in place of the removed import when the config reads a value of the schema as it loads. The import of the integration loaded the schema before the config ran, and `varlock/auto-load` keeps that. A warning names the reason and [the cost](/guide/dotenv#using-env-in-vite-config-ts). These reads count, also in the local modules and workspace packages that the config imports, and in the `svelte.config.js` of `sveltekit()`:
  - An import of `varlock/env`.
  - A variable that the env files set, such as `process.env.API_PORT`, from `process.env`, `import.meta.env`, or the `env` of `node:process`. A read of another variable, such as `process.env.CI`, does not count. Code that only sets or deletes a variable does not count either.
  - Code that migration cannot decide. The warning then says to remove the import if the config needs no value of the schema:
    - A computed key, such as `process.env[name]`, the whole `process.env` object, or a `loadEnv` call.
    - A read that also sets the variable, such as `process.env.API_PORT ??= '3000'`.
    - A read in a function of an object, such as a plugin hook, which can run later.
    - A schema with `@import` or `@setValuesBulk(..., createMissing=true)`, a `.env` that is a named pipe (1Password), a module that migration cannot find or parse, or more than 100 modules.

  Migration does not read the packages in `node_modules`. Add the import yourself for a plugin that reads `process.env` as the config calls it, such as `sentryVitePlugin()` without `authToken`.

- Removes the `@varlock/vite-integration` dependency when no source file and no `imports` entry of `package.json` uses it. In a workspace, migration rewrites the configs of every package first, so a root that declares the dependency for the config of a package loses it in the same run.
- Keeps the `varlock` dependency, which the project uses for the CLI, `varlock/env`, and the server runtime. When the project had `varlock` only as the integration's peer dependency, migration adds it to `dependencies` with the range that Vite+ supports. When the project's range allows older versions, such as `^1.10.0`, migration keeps it and warns, with the `vp add` command that updates it.

Migration removes the calls only all together. It keeps every call, with a warning, in these cases:

- A call is not an item of the `plugins` list of the one config object, such as a call under a condition or in a variable. `mode === 'production' ? [varlockVitePlugin({ ssrInjectMode: 'resolved-env' })] : [varlockVitePlugin()]` would apply the options of one call to every mode. The same applies to calls with different options, an option other than `ssrInjectMode`, or options next to a `dotenv` block. Both integrations then run. Move `ssrInjectMode` to `dotenv.ssrInjectMode` and remove the calls, or set `dotenv: { schema: false }` to keep only yours.
- The config does not `export default defineConfig(...)` from `vite-plus` after the import rewrite, for example a plain object export. Vite+ adds its integration only through `defineConfig`, so the call stays the only integration. To move it, export the config through `defineConfig`, then run `vp migrate --full`.
- The root of the config (`root`, or the package directory) and Vite's `envDir` have no `.env.schema`, and no `package.json` there sets `varlock.loadPath`. Vite+ adds no integration then, so the call stays the only one. To move it, run `vp dotenv init` in that directory, then `vp migrate --full`.
- Migration cannot read the default export of the config, such as `mergeConfig(...)`, or its `root`, `envDir`, or `dotenv`, such as a variable or a spread.

A config that sets [`dotenv: { schema: false }`](/config/dotenv#schema) stays as it is, without a warning: the project keeps its own `varlockVitePlugin()`. Vite+ then does not look for secrets in `import.meta.env` and in the build output. Migration does not offer the varlock step for a package whose configs all do so.

`.env.schema` stays unchanged, and code that imports `varlock/env` keeps working. When the schema has no `@currentEnv`, the Vite commands also load the env files of the Vite mode, such as `.env.production` in `vp build` and `.env.test` in `vp test`. `varlockVitePlugin()` did not load them, so a warning names these files.

To add the types file to the tsconfig and to the formatter ignores, run `vp dotenv init`, which leaves an existing schema unchanged. The migration summary names this command.

## Continuous Integration Rules

Migration replaces exact `voidzero-dev/setup-vp@v1` references in GitHub Actions workflows and composite actions under `.github` with the latest exact `setup-vp` release known to that Vite+ version. The frozen `v1` tag does not receive new releases. Existing exact versions and commit SHAs are left unchanged.

## Node.js Version Rules

Migration converts the Volta `volta.node` pin to `.node-version`, because Vite+ does not read Volta. On an existing Vite+ project this conversion is part of the full setup bucket, so it runs with `vp migrate --full`; fresh migrations run it unconditionally.

- When `.node-version` or `.nvmrc` exists, migration keeps it and skips the Volta conversion. Vite+ reads both files directly (see [Node.js Selection](/guide/env#node-js-selection)).

## Package-Manager Rules

### pnpm

**Root settings location.** pnpm 10.6.2+ uses `pnpm-workspace.yaml` as the single source for supported root settings. Migration moves recognized `package.json#pnpm` fields there, including overrides, peer rules, patch settings, package extensions, architecture and build policy, audit/update configuration, and configuration dependencies. It removes the `pnpm` object when it becomes empty and preserves unknown keys that may belong to other tooling.

- When both files define the same migrated setting, object entries are merged recursively and unique array entries are retained. Values from `package.json#pnpm` win at conflicting scalar leaves, while workspace-only sibling entries are preserved.
- Before pnpm 10.6.2, these settings stay in `package.json#pnpm`. (Workspace settings support arrived incrementally: 10.5.0 in general, 10.5.1 for overrides, 10.6.2 for `peerDependencyRules`. pnpm 11 no longer reads the legacy `package.json` settings.)

**Catalogs.** Catalogs are a separate feature, supported from pnpm 9.5.0, independent of the settings boundary above. Even below 10.6.2, where overrides stay in `package.json#pnpm`, migration still rewrites the workspace catalog off stale wrapper aliases and keeps `catalog:` overrides as references rather than inlining them to concrete versions.

- Dependency references, default and named catalogs, overrides, and `peerDependencyRules` are kept consistent with each other.
- pnpm accepts the logical default catalog as either top-level `catalog` or `catalogs.default`, but not both. Migration preserves the existing form and never creates the other form beside it.
- When an existing named catalog already owns `vite-plus`, `vite`, or `vitest`, migration reuses that managed toolchain catalog for newly added dependencies and overrides. It creates a top-level default catalog only when no managed or default catalog can be reused.

**Peer rules.** The core version encodes the bundled Vite version: core `8.3.5000` bundles Vite `8.3.5` (see the [RFC](https://github.com/voidzero-dev/vite-plus/blob/main/rfcs/core-version-alignment.md)). pnpm checks `vite` peer ranges against the `vite` alias, so a plugin that supports the bundled Vite passes, and a plugin that does not support it fails.

- Migration does not add `vite` to `peerDependencyRules.allowAny` or `peerDependencyRules.allowedVersions`.
- Migration removes `vite` from `allowAny` and removes `allowedVersions.vite` when its value is `'*'`, also when you wrote the entry. Those entries accepted the `1.x` core alias. Another `allowedVersions.vite` range, such as `'7 || 8'`, stays. Migration removes a field, or `peerDependencyRules`, when no entry remains. Other entries stay. The migrate summary names the removed rule.
- For a preview build (`0.0.0-commit.<sha>`) or a Vite+ prerelease core (such as `8.4.0-vp.0`), migration keeps writing the `vite` rule. Package managers do not accept these versions for ranges such as `^8.0.0`.
- On pnpm before 10.2.0, migration also keeps writing the `vite` rule because these versions apply the `vite@*` alias override to peer ranges. pnpm 10.0 and 10.1 can reject the resulting `npm:` peer spec with `ERR_PNPM_INVALID_PEER_DEPENDENCY_SPECIFICATION` before peer rules take effect. Upgrade to [pnpm 10.2.0](https://github.com/pnpm/pnpm/releases/tag/v10.2.0) or later to use the alias.
- After migration, a plugin whose `vite` peer range excludes the bundled Vite (for example `^7.0.0`) produces a peer warning. With `strictPeerDependencies`, the install fails. Update the plugin, or widen the peer range of that plugin only:
  - pnpm 12.17.0 and later: add the override `'vite-plugin-foo>vite:peer': '*'`. pnpm deprecated `peerDependencyRules` in this version.
  - Earlier pnpm versions: add the rule `allowedVersions: { 'vite-plugin-foo>vite': '*' }`.

  Migration removes only the plain `vite` and `vitest` keys, so both forms stay.

**Vitest peer rule.** The `vitest` peer rule accepted the version of the removed `@voidzero-dev/vite-plus-test` wrapper. The managed `vitest` is now the real `vitest` package at the bundled version, so the rule has no purpose.

- Migration does not add `vitest` to `peerDependencyRules.allowAny` or `peerDependencyRules.allowedVersions`, also when the workspace uses Vitest directly.
- Migration removes `vitest` from `allowAny` and removes `allowedVersions.vitest` when its value is `'*'`, also when you wrote the entry. Another `allowedVersions.vitest` range, such as `'4 || 5'`, stays. The migrate summary names the removed rule.
- A workspace that uses Vitest directly keeps the `vitest@*` override. pnpm [applies overrides to peer dependencies](https://pnpm.io/settings/dependency-resolution#overriding-peer-dependencies), so it replaces a declared `vitest` peer range, such as `^4.0.0`, with the bundled version. pnpm then accepts the bundled Vitest without a warning, also for a package that does not support it. A clean install does not prove compatibility: check the `vitest` peer range in the `package.json` of each Vitest plugin.
- In a workspace without that override, a package whose `vitest` peer range excludes the bundled Vitest produces a peer warning. Update the package, or widen the peer range of that package only, in the same forms as for `vite` above (for example `'vitest-plugin-foo>vitest:peer': '*'`).

**Other rules.**

- Packages without a `vite` declaration keep that layout unless their pnpm version needs a direct Vite peer for Vite+-managed Vitest. See [Vite and Overrides](#vite-and-overrides).
- Unrelated selector-shaped and object-valued overrides are preserved.

### npm

- Direct aliases are normalized before the matching override is added, so npm does not fail with `EOVERRIDE`.
- When a real Vite installation changes to the core alias, stale Vite install and lockfile state is removed before reinstalling.
- Opt-in browser-provider layouts get a top-level `vite` edge when nested Vitest packages otherwise cannot resolve it.

### Yarn

- Vite+ does not support Plug'n'Play. Migration detects explicit and implicit PnP and converts the project to `nodeLinker: node-modules`, preserving all unrelated `.yarnrc.yml` settings. `--no-interactive` accepts the conversion; a process-level `YARN_NODE_LINKER=pnp` must be fixed by the caller.
- Before conversion, `vp migrate` can read the Vitest version from `yarn.lock` without loading `.pnp.cjs`. It looks for the workspace's direct `vitest` dependency first. If the workspace gets Vitest from `vite-plus`, it follows that dependency to the bundled `vitest` entry.
- For `catalog:` and named catalogs such as `catalog:tools`, `vp migrate` checks that the workspace entry in `yarn.lock` matches the original reference. It then uses the range from `.yarnrc.yml` to find the locked version. For example, if a project declares `"vitest": "catalog:"`, the catalog specifies `^4 || ^5`, and Yarn locked Vitest to `5.1.3`, migration uses `5.1.3` for the version check.
- Migration writes settings for the Yarn release that runs in the project. If `yarnPath` selects another release than the declared or default Yarn, that release counts. Yarn before 4.10.0 gets concrete versions, without `catalog` or `npmPreapprovedPackages`.
- If the project runs Yarn 4.0 to 4.9 and `packageManager` is its only package manager declaration, migration runs `yarn set version stable`. This command writes the `packageManager` field and leaves `devEngines.packageManager` unchanged, so other projects keep their Yarn release. The migration then writes settings for the new release. If the upgrade fails, it writes concrete versions for the old one.
- Catalog references and user hoisting settings are preserved.
- Migration avoids split Vitest copies under workspace hoisting isolation: it applies a package-level fix where possible and warns when the isolation cannot be changed safely.

### Bun

- Bun catalogs only resolve inside a workspace, which is a root `package.json` with a `workspaces` field. An empty `workspaces` field also counts. In a bun workspace, existing top-level or workspace catalog locations and named catalog references are preserved. A standalone bun project without `workspaces` keeps concrete specs and gets no catalog field, because `bun install` cannot resolve `catalog:` outside a workspace.
- Bun before 1.2.21 reads only catalogs under `workspaces`. On those versions, migration uses catalogs only when the project already has one under `workspaces`, and keeps concrete specs otherwise.
- When an existing named catalog already owns `vite-plus`, `vite`, or `vitest`, migration adds missing toolchain entries to that catalog instead of creating a default catalog beside it.
- The core alias is mirrored as a direct `vite` dependency so Bun sees the peer provider before applying overrides.

## After the Migration

- Each Vite config is inspected for Rolldown-incompatible patterns (such as `manualChunks`). Anything found is reported as a warning; the config is not changed.
- Migration reinstalls dependencies to refresh the lockfile. If installation fails, migration reports the error and exits with a nonzero status.
- When upgrading an existing Vite+ project from Yarn PnP to `node-modules`, migration checks the installed packages after a successful install. It adds Vitest if a package requires it as a peer and removes `@oxlint/plugins` if no code or peer still needs it. These checks trigger one more install only if they change dependency declarations.
- The project's lifecycle scripts run during these installs, but a `vp config` call from `prepare` or `postinstall` does nothing, and Husky skips its install (`HUSKY=0`). Migration applies the Git hook and agent file choices itself, so [a plain upgrade](#upgrade-vs-full-setup), `--no-hooks`, and `--no-agent` leave hooks, `core.hooksPath`, and agent files unchanged.
- When the package manager skips dependency build scripts that still need an approval, the summary lists those packages once with the command to approve them: `vp pm approve-builds` for pnpm, npm, and Bun, or `dependenciesMeta` for Yarn. The list leaves out packages that the migration removed or approved. The migration still succeeds.
- After a successful migration, `vp fmt` runs on the files changed during migration, excluding paths that were already dirty in the Git worktree. Oxfmt selects the supported formats; non-Git projects retain full-project formatting. Formatting is skipped while the project still uses Prettier. A formatter failure is reported as a warning so the migration result and the manual formatting command remain available.
