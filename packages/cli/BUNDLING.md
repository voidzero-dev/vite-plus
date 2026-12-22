# CLI Package Build Architecture

This document explains how `vite-plus` is built and how it re-exports from `@voidzero-dev/vite-plus-core` (bundled vite and rolldown) and from upstream `vitest` to serve as a drop-in replacement for `vite`.

## Overview

The CLI package uses a **5-step build process**:

1. **tsdown Bundle** - Bundle tsdown and its extensions for `vp pack`
2. **tsdown Build** - Bundle all CLI entry points via tsdown
3. **NAPI Binding Build** - Compile Rust code to native Node.js bindings
4. **Core Package Export Sync** - Re-export `@voidzero-dev/vite-plus-core` under `./client`, `./types/*`, etc.
5. **Test Package Export Sync** - Re-export upstream `vitest` under `./test/*`

This architecture allows users to import everything from a single package (`vite-plus`) as a drop-in replacement for `vite`, without needing to know about the separate `@voidzero-dev/vite-plus-core` bundle or `vitest`.

## Core Dependency Identity

The CLI declares its core dependency as `vite`, using
`workspace:@voidzero-dev/vite-plus-core@*` in the workspace and an exact npm
alias in packed releases. Runtime imports and generated shims use `vite` and
its subpaths. This gives the CLI and plugins the same dependency name and
avoids separate core instances under the alias and canonical package name.

`resolve-core.ts` resolves the alias from the selected CLI package and checks
that the core version matches the exact alias in the CLI manifest. The core
version encodes the bundled Vite version, so it differs from the CLI version
(see [Core Version](../core/BUNDLING.md#core-version)). It also checks any Vite
dependency declared by the command's target project. An incidental hoisted peer
does not trigger project validation. These checks run before Vite commands
start. `vp pack` accepts another Vite that supplies Rolldown, as described in
[Rolldown for `vp pack`](#rolldown-for-vp-pack). Keep the canonical name in release metadata and alias targets
to identify the published package.

For npm projects without overrides, pin a declared `vite` alias to the exact
core version that the installed `vite-plus` uses. With a `1.x` core, npm
replaced a tagged alias such as `npm:@voidzero-dev/vite-plus-core@latest` with
upstream Vite to satisfy Vitest's peer range. The encoded core version
satisfies that range, so npm now keeps the alias on the core. The CLI still
rejects upstream Vite and a core version that differs from its alias, and
directs users to `vp migrate`, which writes an exact alias and the
package-manager overrides. The npm fixtures check shared core identity with an
exact alias, a tagged alias, and no project alias.

## Build Steps

### Step 1: Bundle tsdown (`bundleTsdown`)

`build/bundle-tsdown.ts` bundles tsdown, its `@tsdown/exe` and `@tsdown/css` extensions, and the declaration plugin into `dist/tsdown/`. The `imports` field of `package.json` maps `#tsdown` and `#tsdown/internal` to this directory, so `src/` and `dist/` use the same specifier.

1. Bundle `run.mjs`, `index.mjs`, `internal.mjs`, and the two extensions with Rolldown
2. Find the CommonJS packages that the bundle loads, and bundle each one to `npm_entry_*.cjs`
3. Apply the `vp pack` branding and connect tsdown to the bundled extensions
4. Bundle the type declarations with `rolldown-plugin-dts`

The bundle resolves the optional peers of tsdown, the declaration plugin, and `@tsdown/css` from `vite-plus`. The build writes them to `peerDependencies` with the range `*`: npm rejects an install when the range of an optional peer does not match, and it applies this check only to a direct dependency such as `vite-plus`. `tsdown.config.ts` bundles these packages into the CLI entries, because a user project does not install optional peers.

**Input**: `node_modules/tsdown/dist/`
**Output**: `dist/tsdown/`, `dist/esm-shims.js`

#### Rolldown for `vp pack`

The bundle contains no Rolldown. The modules in `src/pack-rolldown/` replace the `rolldown` imports of tsdown and load the Rolldown of the active `vite` at run time:

- Core exports its Rolldown as `vite/rolldown`.
- Upstream Vite has a `rolldown` dependency. This case applies when an override replaces every `vite` package, as [vite-ecosystem-ci](https://github.com/vitejs/vite-ecosystem-ci) does.

Rolldown accepts a built-in plugin only from the same Rolldown version (before Rolldown 1.4, only from the same instance), and `vite` exports such plugins. With the Rolldown of the active `vite`, `pack.plugins` accepts them. The declarations of `vite-plus/pack` import the Rolldown types from `vite`, so the types of these plugins also match. The `Rolldown` export is an exception, because the `Rolldown` type of `vite` has no values. `#rolldown-types` in the `imports` field selects its types: `vite/rolldown` from core, or the types that `vite` exports when that entry is missing. With upstream Vite, TypeScript thus rejects `Rolldown` as a value (`TS1361`).

The build fails when tsdown imports a name that the host modules do not export. `vp pack` prints a warning when a replacement brings a Rolldown outside the range that tsdown declares, because vite-ecosystem-ci tests newer versions. The logger of each pack config reports it, so `failOnWarn` makes the build fail. It stops with an error when the active `vite` has no Rolldown, as with Vite 7.

The host loads Rolldown with a synchronous `require`, so that `require('vite-plus/pack')` works. `src/pack.ts` imports `vite` first. Otherwise, Node.js rejects the `require` while a parallel `import('vite')` loads the same module (`ERR_REQUIRE_ESM_RACE_CONDITION`). The `vp pack` command does not need this import, and it would load all of Vite for each build.

#### CJS dependencies

Tsdown uses `createRequire()` to load some CommonJS dependencies. The build finds and bundles them separately.

`build/find-create-require.ts` uses `oxc-parser` to find patterns like:

```javascript
// Pattern 1: Static import
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('some-cjs-package');

// Pattern 2: Global module
const require = globalThis.process.getBuiltinModule('module').createRequire(import.meta.url);
require('some-cjs-package');
```

`build/build-cjs-deps.ts` creates CJS entry files and bundles them with Rolldown:

```typescript
// Creates: npm_entry_some_cjs_package.cjs
module.exports = require('some-cjs-package');
```

The original `require("some-cjs-package")` calls are rewritten to `require("./npm_entry_some_cjs_package.cjs")`.

### Step 2: tsdown Build (`buildWithTsdown`)

Bundles all CLI entry points using tsdown (configured in `tsdown.config.ts`). The config defines two builds:

**ESM build** — bundles all entry points to `dist/`:

- Public API entries: `bin`, `index`, `define-config`, `config`, `fmt`, `lint`, `pack`, `pack-bin`
- Global command entries: `create`, `migrate`, `version`, `config`, `hooks`, `mcp`, `staged`
- All third-party dependencies are inlined at build time
- Only packages that must be resolved at runtime stay external (NAPI binding, `vite`, `vitest`, `oxfmt`, `oxlint`, `varlock`)
- `@varlock/vite-integration` is inlined, and its `varlock` imports stay external. `varlock` is an optional peer dependency, at the peer range of the integration, that the project installs, so `vp dotenv`, the integration, and `varlock/env` in application code share one copy
- `@varlock/ci-env-info` is inlined. varlock has the same code in its bundle and does not export it. `task-env.ts` uses it to find the CI variables that a cached task must ask the runner for
- Code splitting creates shared chunks for code used by multiple entries
- DTS (`.d.ts`) files are generated for all entries

Keep `vite-plus/config` independent of the main entry. `loadUserConfig` can read
selected literal fields without importing Vite or Vitest. It imports Vite's
`loadConfigFromFile` on demand for dynamic configs and full reads. The entry
uses the default export condition so tools can resolve the project's copy with
`createRequire` before importing it.

**CJS build** — produces dual-format output for:

- `define-config.ts` → `dist/define-config.cjs`
- `index.cts` → `dist/index.cjs`

**Input**: `src/**/*.ts`, `src/**/*.cts`
**Output**: `dist/*.js`, `dist/*.cjs`, `dist/*.d.ts`, `dist/*-<hash>.js` (shared chunks)

### Step 3: NAPI Binding Build (`buildNapiBinding`)

Builds native Rust bindings using `@napi-rs/cli`:

```typescript
const cli = new NapiCli();
await cli.build({
  packageJsonPath: '../package.json',
  cwd: 'binding',
  platform: true,
  release: process.env.VP_CLI_DEBUG !== '1',
  esm: true,
});
```

**Input**: `binding/*.rs` (Rust source)
**Output**: `binding/*.node` (platform-specific binaries)

The build generates platform-specific native binaries and formats the generated JavaScript wrapper with `oxfmt`.

### Step 4: Core Package Export Sync (`syncCorePackageExports`)

Creates shim files that re-export from `@voidzero-dev/vite-plus-core`, enabling this package to be a drop-in replacement for upstream `vite`. This is critical for compatibility with existing Vite plugins and configurations.

**Prerequisites**: The core package must be built first (its `dist/vite/` directory must exist). See [Core Package Bundling](../core/BUNDLING.md) for details on how the core package bundles vite and rolldown.

**Export paths created**:

| Export Path          | Type       | Description                                                                             |
| -------------------- | ---------- | --------------------------------------------------------------------------------------- |
| `./client`           | Types only | Triple-slash reference for ambient type declarations (CSS modules, asset imports, etc.) |
| `./module-runner`    | JS + Types | Re-exports the Vite module runner for SSR/environments                                  |
| `./internal`         | JS + Types | Re-exports internal Vite APIs                                                           |
| `./dist/client/*`    | JS         | Client runtime files (`.mjs`, `.cjs`)                                                   |
| `./types/*`          | Types only | Type-only re-exports using `export type *`                                              |
| `./types/internal/*` | Blocked    | Set to `null` to prevent access to internal types                                       |
| `./pack/client`      | Types only | Triple-slash reference to the client types in `dist/tsdown/`                            |

**Shim file examples**:

```typescript
// dist/client.d.ts (triple-slash reference for ambient types)
/// <reference types="vite/client" />

// dist/module-runner.js
export * from 'vite/module-runner';

// dist/types/importMeta.d.ts (type-only export)
export type * from 'vite/types/importMeta.d.ts';
```

**Note on export ordering**: In `package.json`, the `./types/internal/*` export (set to `null`) must appear before `./types/*` for correct precedence. More specific patterns must precede wildcards.

### Step 5: Test Package Export Sync (`syncTestPackageExports`)

Reads Vitest's exports plus the Playwright and Preview provider packages and creates re-export shims under `./test/*`.

Ship `vite` as a dependency alias for the same `@voidzero-dev/vite-plus-core` version. Vitest v5 requires a `vite` peer. Yarn users must be able to install `vite-plus` without adding `vite` or `vitest` to their project. Keep the alias in `dependencies`, not `devDependencies`.

The main surface mirrors Vitest `5.0.1`, except for package metadata and wildcard
exports. Export tests snapshot the final keys. Vite+ 1.0 removes the legacy
`coverage`, `reporters`, `environments`, and `snapshot` aliases under
`vite-plus/test/`. Run `vp migrate` to replace imports from either `vitest/*`
or `vite-plus/test/*` with the `node` or `runtime` entry:

| Removed path suffix        | Replacement              |
| -------------------------- | ------------------------ |
| `coverage`, `reporters`    | `vite-plus/test/node`    |
| `environments`, `snapshot` | `vite-plus/test/runtime` |

The `vite-plus/test/mocker` shim re-exports `@vitest/mocker`; migration still
uses this path because Vitest v5 has no corresponding entry.

Playwright and Preview provider paths and `browser/providers/*` aliases remain
available. WebDriverIO has no Vite+ shims. Migration restores its legacy aliases
to the community-maintained `@vitest/browser-webdriverio` package. Keep the
optional peer declaration synchronized with Vitest's dependency metadata.
The `plugins/*` compatibility paths mirror public exports of their named
standalone packages and retain upstream type declarations.

Removed runner, suite, expect-plugin, and internal module-runner paths have no
partial shim. Use `TestRunner` and `expect` from `vite-plus/test` where the root
API supports the old symbol. The migration reports uses without a replacement.
The resolver uses an explicit package allowlist, so standalone `@vitest/expect`,
deprecated `@vitest/ws-client`, and `@vitest/istanbul-lib-*` dependencies keep
their own project resolution.

Inline projects inherit the declaring config's Vite+ plugins. Independent
projects (`extends: false` or an external base) receive their own plugins.
Referenced configs that use `defineConfig` or `defineProject` receive the same
integration, including nested projects. Raw referenced configs retain upstream
resolution and its soft coverage-version warning when no Vite+ hook runs.

```typescript
// For each vitest export like "./node"
// Creates a shim file: dist/test/node.js
export * from 'vitest/node';

// For each @vitest/browser-* provider, two shim surfaces are projected:
//   dist/test/browser-playwright.js          (matches old wrapper path)
//   dist/test/browser/providers/playwright.js (alias path)
export * from '@vitest/browser-playwright';
```

Provider `.d.ts` shims are NOT bare re-exports — see the [Provider Type Identity](#why-provider-dts-shims-are-inlined) note below.

**Input**: resolved `vitest/package.json` exports plus each `@vitest/browser-*` package's exports (all resolved via `createRequire`)
**Output**: `dist/test/*.js`, `dist/test/*.d.ts`, updated `package.json` exports

---

## Output Structure

```
packages/cli/
├── dist/
│   ├── bin.js                # CLI entry point (bundled)
│   ├── index.js              # Main entry (ESM, bundled)
│   ├── index.cjs             # Main entry (CJS)
│   ├── index.d.ts            # Type declarations
│   ├── define-config.js      # Config helper (ESM)
│   ├── define-config.cjs     # Config helper (CJS)
│   ├── define-config.d.ts
│   ├── fmt.js                # Re-exports oxfmt
│   ├── lint.js               # Re-exports oxlint types
│   ├── pack.js               # Re-exports the bundled tsdown
│   ├── pack-bin.js           # tsdown CLI for `vp pack`
│   ├── create.js             # Global command: vp create
│   ├── migrate.js            # Global command: vp migrate
│   ├── version.js            # Global command: vp --version
│   ├── config/bin.js         # Global command: vp config
│   ├── hooks/bin.js          # Global command: vp hooks
│   ├── mcp.js                # Global command: vp mcp
│   ├── staged/bin.js         # Global command: vp staged
│   ├── *-<hash>.js           # Shared chunks (code splitting)
│   ├── versions.js           # Generated tool versions
│   ├── client.d.ts           # ./client types (triple-slash ref)
│   ├── module-runner.js      # ./module-runner shim
│   ├── internal.js           # ./internal shim
│   ├── client/               # Synced client runtime files
│   ├── tsdown/               # Bundled tsdown and its extensions
│   ├── types/                # Synced type definitions
│   └── test/                 # Synced test exports
├── binding/
│   ├── index.js              # NAPI binding JS wrapper
│   ├── index.d.ts            # NAPI type declarations
│   └── *.node                # Platform-specific binaries
└── bin/
    └── vp                    # Shell entry point
```

---

## NAPI Targets

The CLI builds native bindings for the following platform targets:

| Target                       | Platform | Architecture | Output File                       |
| ---------------------------- | -------- | ------------ | --------------------------------- |
| `aarch64-apple-darwin`       | macOS    | ARM64        | `vite-plus.darwin-arm64.node`     |
| `x86_64-apple-darwin`        | macOS    | x64          | `vite-plus.darwin-x64.node`       |
| `aarch64-unknown-linux-gnu`  | Linux    | ARM64 glibc  | `vite-plus.linux-arm64-gnu.node`  |
| `aarch64-unknown-linux-musl` | Linux    | ARM64 musl   | `vite-plus.linux-arm64-musl.node` |
| `x86_64-unknown-linux-gnu`   | Linux    | x64 glibc    | `vite-plus.linux-x64-gnu.node`    |
| `x86_64-unknown-linux-musl`  | Linux    | x64 musl     | `vite-plus.linux-x64-musl.node`   |
| `aarch64-pc-windows-msvc`    | Windows  | ARM64        | `vite-plus.win32-arm64-msvc.node` |
| `x86_64-pc-windows-msvc`     | Windows  | x64          | `vite-plus.win32-x64-msvc.node`   |

These targets are defined in `package.json` under the `napi.targets` field.

---

## Rolldown Native Binding Integration

The CLI package integrates with Rolldown at the native binding level, allowing vite-plus to ship as a self-contained package without requiring users to install separate `@rolldown/binding-*` packages.

### Conditional Compilation

Rolldown bindings are **optionally** compiled into the vite-plus native module via Cargo feature flags.

**In `binding/Cargo.toml`**:

```toml
[dependencies]
rolldown_binding = { workspace = true, optional = true }

[features]
rolldown = ["dep:rolldown_binding"]
```

**In `binding/src/lib.rs`**:

```rust
#[cfg(feature = "rolldown")]
pub extern crate rolldown_binding;
```

### Build-Time Feature Activation

`build.ts` enables the `rolldown` and `oxc-node` features for every binding build:

```typescript
// In build.ts
const bindingFeatures = ['rolldown', 'oxc-node'];
await cli.build({
  // napi-rs passes each entry as a separate cargo argument after one `--features`.
  features: [bindingFeatures.join(',')],
  release: process.env.VP_CLI_DEBUG !== '1',
});
```

With the features enabled, the build:

1. Compiles `rolldown_binding` and the vendored `oxc-node` crate into the `.node` file
2. Extracts `napi.dtsHeader` from rolldown's package.json for type definitions
3. Prepends custom type definitions to the generated `.d.ts` file

### Why Conditional Compilation?

| Build Type                                    | Features            | Use Case                                     |
| --------------------------------------------- | ------------------- | -------------------------------------------- |
| `cargo check` / `cargo test -p vite-plus-cli` | None                | Faster Rust iteration without Rolldown       |
| `pnpm build` (debug or release)               | `rolldown,oxc-node` | Full binding with bundled Rolldown and hooks |

### Module Specifier Rewriting

During release builds, the core package rewrites each supported `@rolldown/binding-*` import to the matching Vite+ platform package (see `packages/core/build-support/rewrite-rolldown-binding.ts`):

**Transformation examples**:

| Original Import                    | After Rewrite                            |
| ---------------------------------- | ---------------------------------------- |
| `@rolldown/binding-darwin-arm64`   | `@voidzero-dev/vite-plus-darwin-arm64`   |
| `@rolldown/binding-linux-x64-gnu`  | `@voidzero-dev/vite-plus-linux-x64-gnu`  |
| `@rolldown/binding-win32-x64-msvc` | `@voidzero-dev/vite-plus-win32-x64-msvc` |

This means:

1. The bundled rolldown code in `@voidzero-dev/vite-plus-core/rolldown` resolves native bindings through core's own declared optional dependencies (injected at publish time by `publish-native-addons.ts`)
2. Users don't need to install separate `@rolldown/binding-*` platform packages
3. The platform `.node` file contains both vite-plus task runner and rolldown bindings

### Native Binding Contents

A binding built by `pnpm build` contains:

| Component          | Source                             | Purpose                                     |
| ------------------ | ---------------------------------- | ------------------------------------------- |
| `vt`               | `packages/cli/binding/src/lib.rs`  | Task runner session management              |
| `rolldown_binding` | `rolldown/crates/rolldown_binding` | Rolldown bundler NAPI bindings              |
| `oxc_node`         | `oxc-node/src/lib.rs`              | `vpx <script>` loader hooks, as `oxcNode.*` |

### oxc-node Script Loader

`vpx <script>` runs TypeScript through [oxc-node](https://github.com/oxc-project/oxc-node), vendored like Rolldown (see [the RFC](../../rfcs/vpx-script-execution.md)):

- `sync-remote` clones it into `oxc-node/` at the hash in `packages/tools/.upstream-versions.json`; CI checks it out in `.github/actions/clone`.
- The root `Cargo.toml` links it with `default-features = false`, so it registers no NAPI exports and declares no global allocator, and excludes `oxc-node/` from the workspace, so upstream code is not held to workspace lints. `binding/src/oxc_node.rs` forwards the functions the loader uses under an `oxcNode` namespace, so nothing collides with Rolldown's `transform`. Upstream exposes the frozen tsconfig APIs to embedders without registering NAPI exports. `packages/tools/src/patch-oxc-node.ts` aligns the `oxc`, `oxc_sourcemap`, and `globstar` dependencies and an AST predicate with the workspace's versions, so the binding links one copy of each.
- `src/script-preload.ts` (the `--require` entry), `src/script-register.ts` (the `--import` entry), and `src/script-esm-hooks.ts` call oxc-node's `packages/core/loader.mjs`, as its own `register.mjs` and `esm.mjs` do. `loaderOptions()` in `src/script-hooks.ts` gives it this binding and the runtime helpers. The entries pass `vpx --tsconfig` through `initializeLoader()`. The runtime helpers resolve from `@oxc-project/runtime`, a `vite-plus` dependency. Off-thread ESM hooks receive the preload's frozen tsconfig and dependency policy because each thread has a separate loader context.
- `src/register.ts` exposes `vite-plus/register` for `node --import`. It loads the emitted `script-preload.cjs` and then `script-register.js` by runtime path, so Node.js caches the same registrations used by `vpx`. Keep those paths external to the bundle and list `dist/register.js` in the package's `sideEffects`. The entry skips Node.js internal loader threads to avoid recursively registering a loader through `NODE_OPTIONS`. See the [preload RFC](../../rfcs/script-import-loader.md).
- `loader.mjs`, the files it imports (`cjs-resolve.mjs`, `compiled-file.mjs`, and `watch-report.mjs`), and `signal-ack.mjs` come from the vendored source and are bundled into the loader, so they match the binding. oxc-node does not export `loader.mjs` and `compiled-file.mjs`. `tsdown.config.ts` copies `hook-adapter.mjs` to `dist`, because `compiled-file.mjs` has Node.js load it by its path.
- `src/script-watch.ts` (`dist/script-watch.js`, `vpx --watch`) bundles oxc-node's watcher, `packages/cli/src/watch` (`@oxc-node/cli/watch`), from the vendored source the same way, and runs it with the loader entries next to it. It imports upstream's `watch.d.ts` for types, and a `tsdown.config.ts` plugin swaps in the sources, so type checking never reaches code written against upstream's `@types/node`.
- `pirates`, the CommonJS hook, is bundled into `dist`. So is `cjs-module-lexer`, with which `vp migrate` finds the names that Node.js exports from a CommonJS module.

### Export Chain

Rolldown subpaths are exported by `@voidzero-dev/vite-plus-core`, not `vite-plus`. In projects that alias `vite` to core, they are available as `vite/rolldown` and `vite/rolldown/*`. See [Core Package Bundling](../core/BUNDLING.md#release-build-native-binding-rewriting) for the native binding resolution chain.

### Platform-Specific Publishing

Native bindings are published as separate platform packages for optimal install size:

| Platform          | Published Package                          |
| ----------------- | ------------------------------------------ |
| macOS ARM64       | `@voidzero-dev/vite-plus-darwin-arm64`     |
| macOS x64         | `@voidzero-dev/vite-plus-darwin-x64`       |
| Linux ARM64 glibc | `@voidzero-dev/vite-plus-linux-arm64-gnu`  |
| Linux ARM64 musl  | `@voidzero-dev/vite-plus-linux-arm64-musl` |
| Linux x64 glibc   | `@voidzero-dev/vite-plus-linux-x64-gnu`    |
| Linux x64 musl    | `@voidzero-dev/vite-plus-linux-x64-musl`   |
| Windows ARM64     | `@voidzero-dev/vite-plus-win32-arm64-msvc` |
| Windows x64       | `@voidzero-dev/vite-plus-win32-x64-msvc`   |

These are automatically installed via `optionalDependencies` based on the user's platform. `publish-native-addons.ts` injects the exact-pinned entries into both `vite-plus` (via napi-rs prePublish) and `@voidzero-dev/vite-plus-core` during publish; the committed package.json files carry none of them.

The release build runs `generate-rust-license.ts` for each target. It writes the `LICENSE` file of the platform packages and the release archives, with the license texts of the Rust crates that Cargo links for that target. The release publishes the same file next to `vp-setup.exe`.

Some crates ship without a license file. For each such crate version, and for linked code outside Cargo's dependency graph, `rust-notices.json` lists the upstream notice files and has a reviewed copy of each text. If a dependency upgrade adds a crate or version, or if a text is missing, the `Lint` job fails. Run `node packages/cli/update-rust-notices.ts`, which copies the license files from the commit that the crate was published from, and review the diff. If the source repository has no license file either, add the entry by hand. State what the manifest declares, and do not write a copyright line that upstream does not have.

See `publish-native-addons.ts` for the publishing pipeline.

### Global installation lockfile

The release workflow publishes native bindings, prompts, and core first. It then
publishes `vite-plus` with the `staging` tag and waits until that exact version is
installable. `generate-install-lockfile.ts` runs pnpm `10.34.7`, the same version
used by the installer, in an isolated `vp-global` wrapper directory. The wrapper
pins `vite-plus` to the release version. `pnpm install --lockfile-only` generates
a standard `pnpm-lock.yaml` from the published registry metadata. The script
copies its contents unchanged to `vp-install-lock.yaml` for packaging. The
lockfile includes package integrity and optional dependencies for all supported
platforms.

The workflow saves the lockfile in the `installation-lockfile` artifact before
publishing any global CLI package. Release retries restore that lockfile. If the
artifact is unavailable, the generator can recover the same lockfile from an
already published global platform package. The local CLI is already published,
so retries do not need to preserve or repack a local CLI archive.

Build artifact uploads replace earlier build artifacts when a failed job runs
again, but retries preserve the saved installation lockfile.
Package publication skips versions that npm already accepted, including during
its scanning window. A retry resumes uploads to a draft GitHub release and
leaves an already published GitHub release and its assets unchanged.

Each global CLI platform package and standalone release archive carries the
lockfile beside `vp`. After the global packages propagate, the workflow runs
`npm dist-tag add "vite-plus@${VERSION}" latest`. The installer continues to
select the previous release until this step. The `staging` tag remains available
for inspecting the most recently staged version.

Tag promotion uses npm `11.21.0` with OIDC. The `vite-plus` trusted publisher for
`release.yml` must enable **Allow npm dist-tag**, in addition to its existing
publish permission. See [npm's trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
This is a distribution tag named `staging`, not the separate `npm stage publish`
approval flow.

Bootstrap scripts hand the binary and its companion to self-setup, which uses
`--frozen-lockfile`. Upgrades use the same lockfile. A standalone binary or an
older upgrade client can recover it from the verified platform package. Older
packages without a companion retain their existing installation behavior. The
release-age override remains `0` so a new release can be installed immediately.

Preview builds pack the local packages and global CLI platform packages into
separate artifacts. The trusted publishing workflow first publishes the local
CLI and its dependencies under their exact commit version. It omits the PR URL
from this phase, so the bridge exposes the commit version without moving the
`pr-<number>` tag. A job without publishing credentials then runs the same pnpm
lockfile generator against the registry bridge and bundles the result into the
global CLI packages. The bridge supplies the published archive integrity and
content-addressed URLs directly; the generator does not predict them.

The workflow saves the prepared global packages before publishing them and
reuses that artifact on retries. If a new run has no saved artifact, it recovers
the lockfile from an already published global platform package before attempting
a new pnpm resolution. A final publishing job validates and rebuilds
those global packages, then updates the PR tag. Both publishing jobs re-check PR
authorization and do not run dependency installation or preview code. The fork
approval gate precedes both jobs. Global CLI packages stay outside the locked
local CLI dependency graph, so adding the companion cannot change a hash in the
lockfile.

Use **Re-run failed jobs** to resume a failed release or preview publication.
The release reuses the successful version check against `vite-plus@latest`.
Preview retries still require the same PR head, an open PR, and the
`preview-build` label. If the build artifacts expire, start a new preview build.

---

## Core Package Export Sync Details

### Why Shim Files?

The CLI package creates thin shim files that re-export from `@voidzero-dev/vite-plus-core` rather than bundling the actual code. This approach:

1. **Enables drop-in replacement** - Users can replace `vite` with `vite-plus` without changing imports
2. **Keeps packages in sync** - No need to rebuild CLI when core package changes
3. **Reduces duplication** - No file copying, just re-exports
4. **Preserves module resolution** - Node.js resolves to the actual core package

**Note**: The `@voidzero-dev/vite-plus-core` package itself bundles multiple upstream projects (vite, rolldown). See [Core Package Bundling](../core/BUNDLING.md) for details.

### Export Mapping (Core)

| Upstream Vite Export | CLI Package Export        | Description                                |
| -------------------- | ------------------------- | ------------------------------------------ |
| `vite/client`        | `vite-plus/client`        | Ambient types for HMR, CSS modules, assets |
| `vite/module-runner` | `vite-plus/module-runner` | SSR/Environment module runner              |
| `vite/internal`      | `vite-plus/internal`      | Internal APIs                              |
| `vite/dist/client/*` | `vite-plus/dist/client/*` | Client runtime files                       |
| `vite/types/*`       | `vite-plus/types/*`       | Type definitions                           |

### Type-Only Exports

For `./types/*` exports, shim files use `export type *` syntax (TypeScript 5.0+) to ensure only type information is re-exported:

```typescript
// dist/types/importMeta.d.ts
export type * from 'vite/types/importMeta.d.ts';
```

This is important because `./types/*` only exposes `.d.ts` files and should never include runtime code.

### Internal Types Blocking

The `./types/internal/*` export is set to `null` in package.json to block access to internal type definitions:

```json
"./types/internal/*": null,
"./types/*": { "types": "./dist/types/*" }
```

The `syncTypesDir()` helper skips the top-level `internal` directory when creating shims, since access is blocked at the exports level.

### Client Types (Triple-Slash Reference)

The `./client` export uses a triple-slash reference instead of a regular export because Vite's `client.d.ts` contains ambient type declarations (for CSS modules, assets, etc.) that should be globally available:

```typescript
// dist/client.d.ts
/// <reference types="vite/client" />
```

This allows TypeScript to pick up types like `import.meta.hot`, CSS module types, and asset imports without explicit imports.

---

## Test Package Export Sync Details

### Why Shim Files?

Instead of copying vitest's dist files, we create thin shim files that re-export from `vitest`. This approach:

1. **Keeps packages in sync** - No need to rebuild CLI when vitest is upgraded
2. **Reduces duplication** - No file copying, just re-exports
3. **Preserves module resolution** - Node.js resolves to the actual installed vitest

### Export Mapping (Test)

Every entry under vitest's own `exports` is shimmed under `./test/*` (wildcard exports and `./package.json` are skipped). The shim is purely a re-export — `vite-plus/test` and friends are aliases for the matching subpath of upstream `vitest`. Examples:

| Vitest Export    | CLI Package Export       |
| ---------------- | ------------------------ |
| `vitest`         | `vite-plus/test`         |
| `vitest/browser` | `vite-plus/test/browser` |
| `vitest/node`    | `vite-plus/test/node`    |
| `vitest/config`  | `vite-plus/test/config`  |
| `vitest/runtime` | `vite-plus/test/runtime` |

The full set is regenerated on every build from the upstream vitest `package.json`, so the exact list tracks vitest itself.

In addition to vitest's own exports, the official browser providers have these aliases:

| Provider Package             | CLI Package Exports                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `@vitest/browser-playwright` | `vite-plus/test/browser-playwright`, `vite-plus/test/browser/providers/playwright` |
| `@vitest/browser-preview`    | `vite-plus/test/browser-preview`, `vite-plus/test/browser/providers/preview`       |

Each provider's own subpaths (e.g. `./context`) are mirrored under both alias prefixes.

Browser-context runtime aliases re-export `vitest/browser`, the virtual entry used by Vitest v5. This applies to provider `/context` paths, `./test/browser/context`, `./test/context`, and `./test/plugins/browser-context`. Their declarations retain the upstream browser-context types and module augmentations. The upstream `@vitest/browser/context` JavaScript file is now an error stub, not the browser runtime.

`@vitest/browser` and `@vitest/browser-preview` are bundled runtime dependencies. Playwright stays an optional peer and a development dependency for shim generation. Migration keeps the Playwright provider in the user's dependencies, aligns it with bundled Vitest, and ensures its framework peer.

Vite+ 1.0 has no WebDriverIO exports or shims. Users import from the community-maintained `@vitest/browser-webdriverio` and manage its versions and peers. The optional peer declaration remains synchronized with Vitest's dependency metadata; the development dependency supports compatibility tests only. Migration restores legacy provider aliases to the community package and moves legacy runtime `/context` aliases to the shared `vite-plus/test/browser/context` entry.

#### Why provider d.ts shims are inlined

Provider `.d.ts` shims are NOT plain `export * from '@vitest/browser-playwright'` re-exports — they inline the upstream `.d.ts` content with `vitest/node` / `vitest/browser` / `@vitest/browser*` bare specifiers rewritten to relative paths inside `dist/test/`. The two private shims `dist/test/_at-vitest-browser.d.ts` and `dist/test/_at-vitest-browser/context.d.ts` re-export `@vitest/browser`/`@vitest/browser/context` and are referenced from those rewrites.

This avoids a pnpm-edge type-identity split: when the upstream `.d.ts` is loaded by reference (`export * from '@vitest/browser-playwright'`), TypeScript resolves its internal `import { BrowserProvider } from 'vitest/node'` through the provider package's own pnpm-edge, which can be a different vitest copy than the one a user's `vite.config.ts` sees through `vite-plus`. The mismatch produces two structurally identical but nominally distinct `BrowserProvider` types, so `provider: playwright()` fails the user's typecheck. Rewriting the specifiers routes every type import through vite-plus's own subpath shims, guaranteeing a single vitest identity across the user's whole config.

The copied Playwright declarations still import `playwright` directly. Declare it as an optional peer of `vite-plus`, matching the provider's upstream peer range, so isolated dependency layouts can resolve these types from the copied files.

### Conditional Export Handling

The sync handles complex conditional exports with `import`/`require`/`node`/`types` conditions.

**Vitest's main export** (`"."`):

```json
".": {
  "import": { "types": "...", "node": "...", "default": "..." },
  "require": { "types": "...", "default": "..." }
}
```

**Becomes CLI package export** (`"./test"`):

```json
"./test": {
  "import": {
    "types": "./dist/test/index.d.ts",
    "node": "./dist/test/index.js",
    "default": "./dist/test/index.js"
  },
  "require": {
    "types": "./dist/test/index.d.cts",
    "default": "./dist/test/index.cjs"
  }
}
```

For each condition, appropriate shim files are created:

- `.js` for ESM imports
- `.cjs` for CommonJS requires
- `.d.ts` / `.d.cts` for type declarations

### Shim File Contents

**ESM shim** (`dist/test/browser.js`):

```javascript
export * from 'vitest/browser';
```

**CJS shim** (`dist/test/index.cjs`):

```javascript
module.exports = require('vitest');
```

**Type shim** (`dist/test/browser.d.ts`):

```typescript
import 'vitest/browser';
export * from 'vitest/browser';
```

Note: Type shims include a side-effect import to preserve module augmentations (e.g., `toMatchSnapshot` on the `Assertion` interface).

---

## Build Dependencies

| Package               | Purpose                                                |
| --------------------- | ------------------------------------------------------ |
| `@napi-rs/cli`        | NAPI build toolchain for Rust                          |
| `oxc-parser`          | Search for `require` calls in tsdown                   |
| `oxfmt`               | Code formatting for generated JS                       |
| `rolldown`            | Bundler for tsdown                                     |
| `rolldown-plugin-dts` | Declaration bundler for tsdown                         |
| `tsdown`              | TypeScript bundling, and the bundled tool of `vp pack` |

### Updating tsdown

1. Update `tsdown`, `@tsdown/css`, and `@tsdown/exe` in the catalog of `pnpm-workspace.yaml`
2. Run `pnpm install`, then `node .github/scripts/upgrade-deps.ts --sync-bundled-deps`. If the sync changes a manifest, run `pnpm install` again
3. Run `pnpm -C packages/cli build`. If tsdown imports a new Rolldown export, add it to `src/pack-rolldown/`
4. Test with `pnpm test`

---

## Debug Mode

To build with debug (unoptimized) Rust bindings:

```bash
VP_CLI_DEBUG=1 pnpm build
```

This sets `release: false` in the NAPI build options, producing larger but faster-to-compile debug binaries.

---

## Build Commands

```bash
# Build the CLI package (requires core package to be built first)
pnpm -C packages/cli build

# Build from monorepo root (builds all dependencies first)
pnpm build --filter vite-plus

# Debug build
VP_CLI_DEBUG=1 pnpm -C packages/cli build
```

---

## Package Exports

After building, the CLI package exports:

| Export Path                 | Description                         |
| --------------------------- | ----------------------------------- |
| `.`                         | Main entry (CLI utilities)          |
| `./client`                  | Client types (ambient declarations) |
| `./module-runner`           | Vite module runner for SSR          |
| `./internal`                | Internal Vite APIs                  |
| `./dist/client/*`           | Client runtime files                |
| `./types/*`                 | Type definitions                    |
| `./bin`                     | CLI binary entry point              |
| `./binding`                 | NAPI native binding                 |
| `./test`                    | Test package main entry             |
| `./test/browser`            | Browser testing utilities           |
| `./test/browser-playwright` | Playwright integration              |
| `./test/plugins/*`          | Plugin shims for pnpm overrides     |
| `./package.json`            | Package metadata                    |

See `package.json` for the complete list of exports.

---

## Technical Reference

### Build Flow

```
1. bundleTsdown()            tsdown -> dist/tsdown/
   ├── buildCjsDeps()            Bundle the CommonJS packages that tsdown loads
   ├── brandTsdown()             Replace tsdown names in messages
   └── wireBundledExtensions()   Load the bundled @tsdown/exe and @tsdown/css
2. buildWithTsdown()         tsdown bundle -> dist/*.js, dist/*.d.ts
3. buildNapiBinding()        Rust -> binding/*.node (per platform)
4. syncCorePackageExports()  Read core pkg dist -> dist/client/, dist/types/
   ├── createClientShim()        Triple-slash reference for ./client
   ├── createModuleRunnerShim()  JS + types for ./module-runner
   ├── createInternalShim()      JS + types for ./internal
   ├── syncClientDir()           Shims for ./dist/client/*
   └── syncTypesDir()            Type-only shims for ./types/*
5. syncTestPackageExports()  Read test pkg exports -> dist/test/*
   ├── createShimForExport()     Generate shim files
   ├── createConditionalShim()   Handle import/require conditions
   └── updateCliPackageJson()    Update exports in package.json
```

### Key Constants

```typescript
// Core package name for Vite compatibility exports
const CORE_PACKAGE_NAME = '@voidzero-dev/vite-plus-core';
const CORE_IMPORT_SPECIFIER = 'vite';

// Test package name for re-exports (vitest itself, not a bundled wrapper)
const TEST_PACKAGE_NAME = 'vitest';
```

### Package.json Exports Management

The `exports` field in `package.json` has two categories: **manual** and **automated**.

#### Manual exports

All non-`./test*` exports are manually maintained in `package.json`. These fall into two groups:

**CLI-native exports** — point to CLI's own bundled TypeScript (built by `buildWithTsdown()` via tsdown):

| Export           | Description                |
| ---------------- | -------------------------- |
| `.`              | Main entry (CLI utilities) |
| `./bin`          | CLI binary entry point     |
| `./binding`      | NAPI native binding        |
| `./lint`         | Lint utilities             |
| `./pack`         | Pack utilities             |
| `./package.json` | Package metadata           |

**Core shim exports** — point to shim files auto-generated by `syncCorePackageExports()` that re-export from `@voidzero-dev/vite-plus-core`. The shim files are regenerated on each build, but the `package.json` entries themselves are manual:

| Export               | Description                                                             |
| -------------------- | ----------------------------------------------------------------------- |
| `./client`           | Triple-slash reference for ambient type declarations (CSS modules, etc) |
| `./module-runner`    | Vite module runner for SSR/environments                                 |
| `./internal`         | Internal Vite APIs                                                      |
| `./dist/client/*`    | Client runtime files                                                    |
| `./types/internal/*` | Blocked (`null`) to prevent access to internal types                    |
| `./types/*`          | Type-only re-exports                                                    |

**Note**: The core package's own exports (which the shims point to) are generated upstream by `packages/tools/src/sync-remote-deps.ts`. See [Core Package Bundling](../core/BUNDLING.md) for details.

#### Automated exports (`./test/*`)

All `./test*` exports are fully managed by `syncTestPackageExports()`. The build script:

1. Reads vitest's `package.json` exports (resolved via `createRequire`)
2. Creates shim files in `dist/test/`
3. Removes old `./test*` exports from `package.json`
4. Merges in newly generated test exports
5. Relies on the existing `dist` entry to include the generated `dist/test` shims
