# RFC: Package Manager Detection

## Summary

Document how Vite+ determines which package manager (pnpm/yarn/npm/bun) a project uses. This detection runs automatically before package management commands (`vp install`, `vp add`, `vp remove`, etc.) and drives PM-specific behavior including command translation, lockfile handling, workspace configuration, and matching package-manager shims.

## Detection Algorithm

Vite+ uses a strict priority-ordered algorithm to detect the package manager. The first match wins.

### Priority 1: `packageManager` field in `package.json`

The highest-priority signal. If the root `package.json` contains a `packageManager` field, it is used unconditionally.

```json
{
  "packageManager": "pnpm@10.19.0"
}
```

**Format**: `<name>@<semver>[+<hash>]`

- `name` must be one of: `pnpm`, `yarn`, `npm`, `bun`
- `semver` must be valid (e.g., `10.19.0`, `4.0.0`)
- Optional integrity hash suffix: `pnpm@10.0.0+sha512.abc123...` (see [Integrity Hashes](#integrity-hashes))

**Errors**:

- Unknown name → `UnsupportedDeclaration` error, for any version. Commands that run the package manager fail, and so do `vp env install pm`, `vp env use pm`, and `vp env print pm`. The shims and the other `vp env` commands select no package manager.
- Invalid semver → `PackageManagerVersionInvalid` error

**Reference**: [Node.js Corepack packageManager field](https://nodejs.org/api/packages.html#packagemanager)

The explicit field also controls matching package-manager shims, including aliases generated for that manager. If a project declares `packageManager: "npm@11.14.0"`, the `npm` and `npx` shims run npm 11.14.0. Other aliases follow the same rule: `pnpm`/`pnpx`, `yarn`/`yarnpkg`, and `bun`/`bunx`. If the project declares `pnpm`, `yarn`, or `bun`, invoking `npm` still runs npm; Vite+ never translates one package-manager shim command into another.

When `devEngines.packageManager` is also declared, the `packageManager` field still drives selection, but Vite+ warns when the field's name or version does not satisfy the devEngines constraint (this warning becomes a hard error in a future release; npm already errors in this situation). See [RFC: devEngines Support](./dev-engines.md).

### Priority 2: `devEngines.packageManager` field in `package.json`

If there is no `packageManager` field, Vite+ checks `devEngines.packageManager`, following the [devEngines spec](https://github.com/openjs-foundation/package-metadata-interoperability-working-group/blob/main/devengines-field-proposal.md):

```json
{
  "devEngines": {
    "packageManager": {
      "name": "pnpm",
      "version": "^11.0.0",
      "onFail": "download"
    }
  }
}
```

- Accepts a single object or an array of objects; entries are evaluated in order and the first entry with a supported `name` wins.
- `name` must be one of `pnpm`, `yarn`, `npm`, `bun`. Unsupported names are skipped in array form. When no entry names a supported package manager, the effective `onFail` of the last entry decides: `ignore`/`warn` continue down the detection chain, `error`/`download` fail with a clear message.
- `version` may be exact, a semver range, or absent (any version satisfies). A pnpm range resolves first to the version that `pnpm-lock.yaml` locks, when pnpm would switch to that version for the command (see [dev-engines §3.2](./dev-engines.md#32-resolving-a-devenginespackagemanager-entry)). Other ranges, and a pnpm range without a usable lock, use the highest satisfying version cached for the configured registry. If no version matches, Vite+ requests the abbreviated metadata document from the registry and selects the latest satisfying version. Prereleases are excluded unless the range itself contains a prerelease marker and no stable version satisfies it.
- A range source is never frozen into an exact `packageManager` field; the range stays the source of truth.
- `onFail` is otherwise parsed and preserved but not yet acted on: a selected (supported) entry whose version cannot be resolved or downloaded surfaces an error rather than falling back. See the RFC's [Deferred / Future Work](./dev-engines.md#deferred--future-work).

See [RFC: devEngines Support](./dev-engines.md) for the full semantics (conflict handling, doctor checks, and the deferred `onFail` matrix).

### Priority 3: Lockfiles

If neither `packageManager` nor `devEngines.packageManager` is found, Vite+ checks for lockfiles in the workspace root. Checked in this order:

| File                  | Detected PM | Notes                            |
| --------------------- | ----------- | -------------------------------- |
| `pnpm-workspace.yaml` | pnpm        | Workspace definition file        |
| `pnpm-lock.yaml`      | pnpm        | Lockfile                         |
| `yarn.lock`           | yarn        | Lockfile                         |
| `.yarnrc.yml`         | yarn        | Yarn Berry (v2+) configuration   |
| `package-lock.json`   | npm         | Lockfile                         |
| `bun.lock`            | bun         | Text-format lockfile (preferred) |
| `bun.lockb`           | bun         | Binary-format lockfile (legacy)  |

When detected from lockfiles, version is set to `"latest"` (resolved during download). A `yarn.lock` from Yarn 1 (`# yarn lockfile v1`) sets the range `1.x` instead, because Yarn 2+ would convert it.

### Priority 4: Configuration files

Lower-priority config files that indicate a package manager:

| File              | Detected PM | Notes                                       |
| ----------------- | ----------- | ------------------------------------------- |
| `.pnpmfile.cjs`   | pnpm        | [pnpm hooks](https://pnpm.io/pnpmfile)      |
| `pnpmfile.cjs`    | pnpm        | Legacy format (pnpm v5.x)                   |
| `bunfig.toml`     | bun         | [Bun configuration](https://bun.sh/docs/pm) |
| `yarn.config.cjs` | yarn        | Yarn Berry (v2+) configuration              |

### Priority 5: Explicit default

If a caller provides a default package manager type (used internally by some code paths), that default is used with version `"latest"`.

Package-manager commands provide pnpm as the default, including outside a project, without prompting or creating a manifest. Without a caller-provided default, Rust detection returns an error when no manager is recognized.

When project detection finds no package manager, `vp create` and `vp migrate` can use the shared TypeScript selector described below.

## Package Manager Selection for `vp create`

`vp create` uses the first matching source in this order:

1. The `VP_PACKAGE_MANAGER` environment override (for example, `pnpm@10.6.1`).
2. The package manager detected for an existing monorepo.
3. The `--package-manager` flag.
4. The package manager detected in the current directory or an ancestor outside a monorepo.
5. The launcher identified by the first name in `npm_config_user_agent` (for example, `npm` for `npm create vite-plus`).
6. The shared interactive prompt or non-interactive default.

For example, this command selects Bun even if a parent directory has a standalone pnpm project. Inside an existing pnpm monorepo, it keeps pnpm. An explicit `VP_PACKAGE_MANAGER` takes precedence in both cases.

```bash
vp create vite:library --no-interactive --package-manager bun
```

The shared selector prefers the first available manager in the order **pnpm, npm, Yarn, Bun**. Without a global installation, only managers on `PATH` are available. A global installation can also allow Vite+ to download managers. If none are available, selection fails.

In interactive mode, the prompt highlights the preferred manager and disables unavailable choices. In non-interactive mode, the selector uses the preferred manager automatically.

If the non-interactive default is missing or cannot run, `vp create` retries with npm. This retry only applies to the automatic default. For example, if you pass `--package-manager pnpm` and pnpm is unavailable, the command fails.

## Non-Mutating Resolution

Detection and download never rewrite `package.json`. A `devEngines.packageManager` range remains the source of truth, while lockfile, config, and default detection resolve a managed package manager for the current command without adding a manifest field.

Projects that require a deterministic declaration can pin it explicitly with `vp env pin <package-manager>@<version>`. Commands that modify dependencies, including `vp install` and `vp add`, require an existing `package.json` instead of creating one automatically.

## Version Resolution

| Detection method                              | Version used                                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `packageManager` field                        | Exact version from field (e.g., `10.19.0`)                                                      |
| `devEngines.packageManager` (exact version)   | Exact version from field                                                                        |
| `devEngines.packageManager` (range or absent) | Highest match cached for the configured registry, otherwise the latest match from that registry |
| `devEngines.packageManager` (pnpm range)      | Version locked in `pnpm-lock.yaml` when pnpm would switch to it, otherwise as the row above     |
| `yarn.lock` from Yarn 1                       | As the range `1.x`                                                                              |
| Lockfile/config detection                     | `"latest"`: resolved to latest stable version from npm registry                                 |
| Interactive selection                         | `"latest"`: resolved to latest stable version from npm registry                                 |

**Special cases**:

- **yarn ≥ 2.0.0**: Downloads from `@yarnpkg/cli-dist` instead of the `yarn` npm package, and extracts only `bin/yarn.js`. Every 2.x prerelease counts as Yarn 2 or later; see [the Yarn 2 boundary](#the-yarn-2-boundary).
- **bun**: Downloads platform-specific native binary from `@oven/bun-{os}-{arch}` (including musl variants for Alpine Linux)

### Registry selection

For managed package-manager metadata and downloads, `NpmConfig::load_for_package_manager()` reads the selected global file and the user file (default `~/.npmrc`). `VP_PM_REGISTRY` overrides the default registry from those files. Scoped registries and credentials come from the trusted files.

npm can pass project settings to child processes. Vite+ skips project and workspace `.npmrc` files and ignores `NPM_CONFIG_REGISTRY` in any letter case for managed downloads. The only npm environment settings it reads are the exact uppercase file selectors `NPM_CONFIG_USERCONFIG` and `NPM_CONFIG_GLOBALCONFIG`. It also excludes npm configuration variables from interpolation. Dependency requests retain their usual project configuration.

## Integrity Hashes

A `packageManager` field can carry an integrity hash: `yarn@4.17.1+sha512.ccbf…`. So can an exact version in `devEngines.packageManager`: `4.17.1+sha512.ccbf…`. `corepack use` writes that suffix. Vite+ hashes the same artifact as Corepack, so one pin works under both tools.

| Package manager              | What the declared hash covers    | What Vite+ also verifies                                   |
| ---------------------------- | -------------------------------- | ---------------------------------------------------------- |
| Yarn 2 and later             | the extracted CLI, `bin/yarn.js` | —                                                          |
| npm, pnpm ≤ 11, Yarn Classic | the npm package tarball          | —                                                          |
| pnpm ≥ 12                    | the main `pnpm` tarball          | the platform package against the registry `dist.integrity` |
| bun                          | the main `bun` tarball           | the platform package against the registry `dist.integrity` |

For a fresh Bun install, Vite+ downloads the main `bun` tarball only when a declared hash needs verification. It still installs the platform-specific binary and verifies that package against the registry's required `dist.integrity`.

Yarn 2 and later is the exception because Corepack installs Berry from a single file, `repo.yarnpkg.com/<version>/packages/yarnpkg-cli/bin/yarn.js`, and hashes that file. Vite+ downloads the `@yarnpkg/cli-dist` tarball instead, so it extracts `bin/yarn.js` and hashes that entry. The bytes are the same; only the basis differs. Vite+ hashed the tarball before, which made a pin written by `corepack use` fail (issue #2209).

That pin covers one file inside an otherwise unauthenticated archive, so Vite+ writes only that entry to disk. No other archive entry reaches the install directory, and an archive-controlled path or symlink cannot escape it.

### When Vite+ verifies a pin

Vite+ hashes the artifact when it downloads it and stores the verified install under `<DATA>/package_manager/<name>/.cache-v1/<version>/p-<key>/`. The `p-` prefix marks a project integrity pin. The key is a fingerprint of the pin and the full registry URL, including its path. For pnpm 12+ and Bun, it covers both the main and platform package registries. A hash mismatch stops the command with `Hash mismatch for <name>@<version>` and identifies the artifact the hash covers.

On a cache miss at the default npm registry, Vite+ can reuse a complete `.verified-v1` install of npm, pnpm through version 11, or Yarn Classic. The old key is the first 32 hexadecimal digits of the SHA-256 of the full `sha512.<hex>` pin verified at installation. Vite+ checks the package name, version, launchers and key. It compares the full pin with the pnpm digest built into setup for that exact release, or with the official version's `dist.integrity` for other releases. A project pin alone cannot authorize reuse.

Vite+ writes `verified.json` atomically alongside the package directory. The record identifies the registry that confirmed the digest. The original download could have come from a mirror. Subsequent uses check the record and installation locally. The original files stay in place. For example, after confirming setup's pnpm for regular use, the old key contains both entries below.

```text
package_manager/pnpm/.verified-v1/10.34.10/db62e5c0e86f69a77a0ba553ccc2f5ad/
├── pnpm/
└── verified.json
```

Only a confirmed legacy install appears in `vp env list`. Setup can still use its own pnpm before confirmation. If confirmation fails or the install is incomplete, Vite+ uses the normal download and pin checks. Custom registries, native platform packages and Yarn 2+ skip this compatibility check.

A complete keyed directory is never replaced, so a verified install stays stable while a command runs it.

Vite+ does not read the CLI again on every command. This assumes that only trusted users can write to the [data directory](./directory-layout.md#category-mapping) containing the verified install.

An integrity failure stops the command that needs the package manager, including `vp run` and `vp exec`. Those commands otherwise continue when the managed package manager is missing, for example with no network or an unknown version. A swallowed integrity failure would surface later as "command not found".

### Installs without an integrity hash

When the project supplies no integrity hash, Vite+ verifies the download against the registry's `dist.integrity`. It stores the install under `<DATA>/package_manager/<name>/.cache-v1/<version>/r-<key>/`. The `r-` prefix marks an install verified with registry metadata. The key identifies the registry that serves the executable package, including the registry path. Vite+ uses the scoped registry for `@yarnpkg/cli-dist` or the native platform package when configured.

Exact versions and ranges without an integrity hash reuse only complete `r-` installs with a matching registry key. Vite+ ignores older version directories that lack registry information and downloads the selected version again on first use. `vp env clean` and `vp env uninstall` can remove the older directories.

### The Yarn 2 boundary

Corepack splits Yarn at 2.0.0 and matches that range with `satisfiesWithPrereleases`, which drops the prerelease tag before it compares. Every 2.x prerelease is therefore a Berry version to Corepack. Vite+ compares the major number alone and agrees: `yarn@4.0.0-rc.53` resolves from `@yarnpkg/cli-dist`. A `>=2.0.0` semver range would exclude that version and send it to the Yarn Classic package, which never published it.

## Workspace and Monorepo Detection

Workspace detection determines `is_monorepo` based on:

- `pnpm-workspace.yaml` → monorepo (pnpm)
- `package.json` with `workspaces` field → monorepo (npm/yarn/bun)

The package manager type and monorepo status together drive:

- Which lockfile patterns to watch for cache invalidation
- Whether catalog support is available (pnpm, yarn, bun — not npm)
- How workspace filters (`--filter`) are translated

## Detection Signals Summary

### Per package manager

| Package Manager | Lockfiles               | Config Files                                           | Fields                                        |
| --------------- | ----------------------- | ------------------------------------------------------ | --------------------------------------------- |
| pnpm            | `pnpm-lock.yaml`        | `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `pnpmfile.cjs` | `packageManager`, `devEngines.packageManager` |
| yarn            | `yarn.lock`             | `.yarnrc.yml`, `.yarnrc`, `yarn.config.cjs`            | `packageManager`, `devEngines.packageManager` |
| npm             | `package-lock.json`     | —                                                      | `packageManager`, `devEngines.packageManager` |
| bun             | `bun.lock`, `bun.lockb` | `bunfig.toml`                                          | `packageManager`, `devEngines.packageManager` |

### Cache invalidation (fingerprint ignores)

Each package manager has specific files that trigger cache invalidation when changed:

| Package Manager | Watched Files                                                                        |
| --------------- | ------------------------------------------------------------------------------------ |
| pnpm            | `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.pnpmfile.cjs`, `pnpmfile.cjs`, `.pnp.cjs` |
| yarn            | `.yarnrc`, `.yarnrc.yml`, `yarn.config.cjs`, `yarn.lock`, `.yarn/**/*`, `.pnp.cjs`   |
| npm             | `package-lock.json`, `npm-shrinkwrap.json`                                           |
| bun             | `bun.lock`, `bun.lockb`, `bunfig.toml`                                               |
| All             | `**/package.json`, `.npmrc`                                                          |

## Implementation

### Rust (core detection)

- **File**: `crates/vp_pm_cli/src/package_manager.rs`
- **Function**: `get_package_manager_type_and_version()` — priority-ordered detection
- **Function**: `download_package_manager()` — download, verify, and store the install under its integrity or registry key
- **Function**: `ensure_package_manager_bin()` — resolve the executable, shared with the global shim
- **Function**: `resolve_install()` — select the executable package and derive its install directory from the integrity hash or registry
- **Enum**: `PackageManagerType` — `Pnpm`, `Yarn`, `Npm`, `Bun`
- **File**: `crates/vp_pm_cli/src/local_cli.rs` — `is_available_for_local_cli()` and `provide_for_local_cli()` check availability and supply the selected manager

### TypeScript (CLI integration)

- **File**: `packages/cli/src/utils/workspace.ts` — `detectWorkspace()` wraps NAPI binding
- **File**: `packages/cli/src/utils/prompts.ts` — `selectPackageManager()` for create/migrate prompts and the non-interactive default
- **File**: `packages/cli/src/create/bin.ts` — selection priority and eligibility for the npm retry
- **File**: `packages/cli/src/create/utils.ts` — `detectLauncherPackageManager()` reads the launcher name

### NAPI binding (bridge)

- **File**: `packages/cli/binding/src/package_manager.rs` — exports `detectWorkspace()`, `getPackageManagerOverride()`, `availablePackageManagers()`, and `downloadPackageManager()` (including the npm retry)

## Future Enhancements

### Multiple lockfile conflict resolution

Currently, if multiple lockfiles exist (e.g., both `pnpm-lock.yaml` and `package-lock.json`), the first one found in priority order wins silently. A future enhancement could warn about conflicting lockfiles and suggest cleanup.
