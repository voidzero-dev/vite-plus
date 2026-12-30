# Environment

`vp env` manages the complete JavaScript environment: one Node.js runtime and one selected package manager. npm, pnpm, Yarn, and Bun are peer package-manager families. It belongs to the [global CLI](/guide/global-cli) and is not included in the project-local `vite-plus` package.

Looking for `.env` files and environment variables? See [Env Files](/guide/dotenv).

## Overview

Think of the project environment as two independently selected components:

- **Node.js** is the runtime used to execute JavaScript tools and scripts. Each project can declare the Node.js version it needs.
- **The package manager** installs and manages project dependencies. Each project can select npm, pnpm, Yarn, or Bun and declare its version.

For example, a project can use Node.js 24 with pnpm 10. Changing its Node.js version does not change its package-manager selection, and switching from pnpm to Yarn does not change its Node.js version. Vite+ resolves both components when you run a command so that you can move between projects without manually switching tools.

Vite+ connects these selections to your shell through **shims**: small launchers named `node`, `npm`, `pnpm`, `yarn`, and `bun`, along with their aliases. In managed mode, a shim resolves and launches the appropriate tool for the current project. Commands such as `vp install` use the project's selected package manager; invoking `pnpm` directly always runs pnpm, even in a project that selects another manager.

Managed mode is on by default, so Node.js and configured package-manager shims resolve through Vite+ and pick the right versions for the current project. Fresh installers record managed mode for npm, pnpm, Yarn, and Bun after the user enables environment management.

Use `vp env off` to disable managed mode for Node.js and package managers. See [Environment Modes](#environment-modes) below for details and how to switch to system tools.

Most commands operate on both components when no selector is given. Add `node`, `pm`, `npm`, `pnpm`, `yarn`, or `bun` to narrow the command. `pm` means all four families for listing and cleanup, but the single selected package manager for project operations.

Unqualified versions remain Node.js versions for compatibility:

```bash
vp env pin 22.0.0               # Node.js only
vp env pin pnpm@10.18.0         # pnpm only
vp env pin node@24 pnpm@12      # Both components
vp env pin 22.0.0 pnpm@10.18.0  # Also both components
```

Use `vp env pin` to save a project's versions, `vp env default` to set fallback versions, and `vp env use` to override versions for the current shell. Run `vp env current` to see the resolved environment.

## Node.js Selection

To select the project's Node.js version, Vite+ checks the current directory first, then walks up through its parents. The nearest directory with a supported declaration wins. Within each directory, sources are checked in this order:

1. `.node-version` file
2. `devEngines.runtime` in `package.json` (the [devEngines standard](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#devengines))
3. `engines.node` in `package.json`
4. `.nvmrc` file

When the version is a range, Vite+ uses the highest installed release that matches, preferring LTS releases. It downloads a release only when none matches. To get a newer one, run `vp env install <version>`.

If no directory declares a version, Vite+ uses the global default (`vp env default`) and then the latest LTS. The default can also be [the Node.js of your system](#system-node-js-as-the-default). For a template that does not support this version, `vp create` can [select another one](/guide/create#node-js-version-for-npm-templates).

The `lts` alias selects the newest LTS release. The `latest` alias selects the newest stable release, LTS or not, and skips pre-releases such as `27.0.0-alpha.0.0.0`. To use a pre-release, specify its exact version.

`devEngines.runtime` ranks above `engines.node` because it declares the development-environment requirement, while `engines.node` is a consumer-facing support range. `vp env doctor` warns when declared sources conflict.

`devEngines.runtime.version` accepts only semver versions and ranges, as in npm and pnpm. Aliases such as `lts/*` and `latest` work in `.node-version`, `.nvmrc`, and CLI arguments, but not in this field. When this field selects the Node.js version, an alias makes the command fail with the default `onFail` (`error`) or `download`. With `warn` or `ignore`, Vite+ skips the entry and checks the next sources. When a valid `.node-version` in the same directory selects the version, an alias in this field only causes a warning, and no warning when its `onFail` is `ignore`. To pin the current LTS release there, run `vp env pin lts`.

::: tip Using pnpm with Vite+ runtime management
pnpm can also manage the runtime declared in `devEngines.runtime`. When both pnpm and Vite+ manage Node.js, they can download the same version separately or select different versions, causing inconsistent behavior between commands.

If your project uses Vite+ to manage Node.js and pnpm versions, add these settings to the project's `pnpm-workspace.yaml` (pnpm 11+):

```yaml
runtimeOnFail: ignore
pmOnFail: ignore
```

[`runtimeOnFail`](https://pnpm.io/settings/cli#runtimeonfail) disables pnpm's automatic management of declared runtimes. [`pmOnFail`](https://pnpm.io/settings/cli#pmonfail) prevents pnpm from switching to the package-manager version declared in `package.json`. Commit these settings so the project shares the same policy.

`runtimeOnFail: ignore` also affects other declared runtimes, including Bun and Deno. If the project relies on pnpm to manage them, consider that before enabling this setting. Switching an existing project to this policy can change runtime entries in `pnpm-lock.yaml` on the next install; review and commit those changes with the configuration.
:::

### System Node.js as the Default

To keep the Node.js that you already have, for example from Homebrew or mise, set the default to `system`:

```bash
vp env default system
```

- A project that declares a version uses managed Node.js. This also applies to `VP_NODE_VERSION` and `vp env use`.
- In any other directory, `node` runs the next `node` on `PATH` after the Vite+ shims. Vite+ downloads nothing. The `engines.node` of a package in `node_modules` does not select a version.
- If `PATH` has no other `node`, Vite+ uses the latest LTS.

npm comes with the selected Node.js, unless a [package-manager version](#package-manager-selection) is set. `vp` commands such as `vp exec`, `vp run`, and `vpx` follow the same rules. [Global packages](/guide/package-management/global-packages#storage-node-js-and-npm) use the latest LTS.

Keep managed mode (`vp env on`) for this default. `vp env off` also prefers the system Node.js in projects that declare a version.

If the next `node` belongs to a version manager, the manager selects the version. When it has none for the directory, the `node` after it on `PATH` runs. A manager that adds arguments to `node` can start the Vite+ shim again without end. The shim then stops with an error. Select a version in the manager, or set another default.

## Package-Manager Selection

Package-manager selection uses this priority:

1. Explicit command override
2. `VP_PACKAGE_MANAGER`
3. Top-level `packageManager`
4. `devEngines.packageManager`
5. Lockfile or manager-specific configuration
6. The named package manager's global default version
7. The named shim's latest release (Node.js' bundled version for `npm`)

`VP_PACKAGE_MANAGER` selects the manager and version for commands such as `vp install`. Direct package-manager shims ignore this variable and use independent version overrides:

| Variable          | Shims                       |
| ----------------- | --------------------------- |
| `VP_NPM_VERSION`  | `npm`, `npx`                |
| `VP_PNPM_VERSION` | `pnpm`, `pnpx`, `pn`, `pnx` |
| `VP_YARN_VERSION` | `yarn`, `yarnpkg`           |
| `VP_BUN_VERSION`  | `bun`, `bunx`               |

These variables accept a version, range, or npm dist-tag, such as `10.18.0`, `10`, `latest`, or `latest-10`, and override the matching shim's project and default versions. They do not change the manager or version selected by `vp install`. `VP_NPM_VERSION` also selects the npm for [global packages](/guide/package-management/global-packages#storage-node-js-and-npm).

`vp env use pnpm@10.20.0` sets `VP_PNPM_VERSION` for the current shell, just as `vp env use node@22` sets `VP_NODE_VERSION`. Each package manager has its own override, so switching Yarn does not clear a pnpm override. `vp env use` does not set or clear `VP_PACKAGE_MANAGER`.

Direct shims resolve their version from the matching environment variable, then the matching session file when no shell wrapper is available, then project configuration and the family default. `vp env current pnpm` and `vp env which pnpm` inspect this shim selection; `vp env current pm` reports the manager selected for vp commands.

```bash
VP_PACKAGE_MANAGER=pnpm@10.18.0 vp install
VP_PNPM_VERSION=10.20.0 pnpm --version
```

The overrides apply in managed mode. A package manager can also perform its own version switching after Vite+ launches it; for example, pnpm 11+'s [`pmOnFail`](https://pnpm.io/settings/cli#pmonfail) defaults to `download` and may switch back to the version in `package.json`. To let Vite+ control the pnpm version, set `pmOnFail: ignore` in the project's `pnpm-workspace.yaml`. In pnpm 10, the corresponding setting is `managePackageManagerVersions`.

When `devEngines.packageManager` declares a pnpm version range, Vite+ selects the version that `pnpm-lock.yaml` locks within that range, because pnpm switches to that version on startup. pnpm 11+ records it in the env document at the start of the lockfile (`importers["."].packageManagerDependencies.pnpm`). When `lockfileDir` or `--lockfile-dir` moves the lockfile, Vite+ reads it from that directory. The lockfile is that of the project that pnpm runs the command in: `pnpm --dir docs install` selects the version for the project in `docs`, and `--ignore-workspace` makes a workspace package a standalone project.

Vite+ ignores the lock when pnpm does not switch versions:

- `pmOnFail`, or the `onFail` of the `devEngines` entry, is not `download`.
- `lockfile` is `false`, as with `--no-lockfile`.
- `PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS` is `false`.
- The command is one that pnpm runs with the version that started it, such as `pnpm dlx`, a global install, or `pnpm config get` without `--location project`.

Vite+ reads `pmOnFail`, `lockfile`, and `lockfileDir` from the same sources as pnpm, in pnpm's order of priority: the command line, `PNPM_CONFIG_*` environment variables, then `pnpm-workspace.yaml`. `pmOnFail` also comes from pnpm's global `config.yaml`, which has the lowest priority. The command line is that of the `pnpm` shim, of a vp command such as `vp install --no-lockfile`, or of the pnpm command that `vp env exec --node <version>` runs. Options after a script name belong to the script: `pnpm build --dir ../dist` and `pnpm run build --dir ../dist` use the pnpm of the current project.

Without a usable lock, Vite+ considers only pnpm versions cached without a project integrity hash. Each version must come from the registry configured for its executable. Vite+ selects the highest version that satisfies the range. If no cached version qualifies, Vite+ uses registry metadata to find the latest matching release.

After you switch registries, `vp env list` can still show versions from the previous registry that Vite+ cannot use offline.

A project selection applies only to its matching shims. For example, pnpm controls `pnpm`, `pnpx`, `pn`, and `pnx`; invoking `npm` still resolves npm independently. Without a matching project selection, a named shim uses its configured default version and otherwise uses the latest release without prompting. The npm shim falls back to Node's bundled npm. `vp env use npm` selects standalone npm's latest release for the current shell when no project version or global default is configured.

Package-manager specs follow npm's order: an exact version, then a semver range, then a dist-tag. `default` is an alias of `latest`, except for npm, where it selects the npm on `PATH`.

Vite+ uses your [npm registry settings](/guide/global-cli#npm-config-registry) to resolve and download managed package managers. It skips project and workspace `.npmrc` files for these requests. Your package manager still uses its usual configuration to install dependencies.

::: details Dist-tag caching
When a package-manager dist-tag such as `latest` or `latest-10` is resolved, including a named shim falling back to the latest release, the resolved version is cached for one hour. An expired cache remains available when the registry cannot be reached. Registries other than `https://registry.npmjs.org` that have configured credentials are queried on every resolution, because their responses can differ between users.
:::

`pn` runs the same managed binary as `pnpm`, and `pnx` runs the same managed binary as `pnpx` (`pnpm dlx`). These aliases also work with managed pnpm versions older than v11.

## Environment Modes

Managed mode is on by default, so Node.js and configured package-manager shims resolve through Vite+ and pick the right versions for the current project. Fresh installers record managed mode for npm, pnpm, Yarn, and Bun after the user enables environment management.

To enable managed mode, run:

```bash
vp env on
```

This enables managed mode for both components. Their modes can also be changed independently, including one package-manager family:

```bash
vp env on node
vp env off pm
vp env off pnpm
vp env on bun
```

If you do not want Vite+ to manage Node.js first, run:

```bash
vp env off
```

This switches both components to system-first mode. Vite+ prefers system tools and falls back to managed installations. Mixed configurations compose: package-manager launchers that look up Node.js through PATH receive the runtime selected by the Node mode.

Using `pm` records the selected mode for all currently supported package managers and replaces their individual choices. An unscoped `on` or `off` does the same while also changing Node.js.

## Commands

### Setup

- `vp env setup` creates tool shims and writes shell setup scripts.
- `vp env setup --refresh` recreates Vite+ shims and regenerates shell setup scripts using your saved preferences.
- `vp env on` / `vp env off` switches between Vite+-managed and system-first modes; append `node`, `pm`, `npm`, `pnpm`, `yarn`, or `bun` to narrow the change.
- `vp env print` prints PATH setup for both components; append a selector to print one.

Upgrades refresh the setup automatically. Open a new terminal or reload your shell setup script afterward.

PowerShell needs to dot-source the generated setup script in the current shell before `vp env use` can affect only that shell session:

```powershell
. "$env:APPDATA\vite-plus\env.ps1"
```

If an older Vite+ install uses `%USERPROFILE%\.vite-plus`, source the `env.ps1` file in that directory instead.

Add that line to the end of your PowerShell `$PROFILE` to apply it automatically in new shells. It does not require elevated privileges.

Create the profile file if it does not already exist:

```powershell
if (-not (Test-Path $PROFILE)) { New-Item $PROFILE -Force }
```

Open the profile file for editing:

```powershell
Invoke-Item $PROFILE
```

Windows Command Prompt (`cmd.exe`) cannot define the wrapper function needed for `vp env use` to update the current shell session. Use the generated `vp-use.cmd` command instead:

```batch
vp-use 20
node --version
vp-use --unset
```

Only `vp env use` needs this alternate command. Other `vp env` commands work normally in Command Prompt. `vp env setup` creates `vp-use.cmd` in the bin directory on Windows.

In CI, `vp env use` can run without shell initialization. It writes a temporary session file per runtime or package manager in the resolved state directory, such as `.session-node-version` or `.session-pnpm-version`. Later shim calls in the same job use these files to resolve the same environment.

#### Shell completion

The global CLI supports Tab completion in Bash, Zsh, Fish, Nushell, and PowerShell. Run `vp env setup` and follow its printed shell setup instructions to enable it. Press Tab to complete commands or [task names](/guide/run#overview) after `vp run` and `vpr`. Task completion reads project files without starting Node.js or running project code.

- **Zsh**: Run `autoload -Uz compinit; compinit` before loading the setup script if your shell has not initialized completion.
- **Nushell**: Completion requires `fish` on `PATH`. Use Nushell 0.112.1 or later; see [Nushell version](/guide/global-cli#nushell-version).

### Manage

- `vp env default` shows the global Node.js default and each configured package-manager version. Bare versions set Node.js; qualified specs such as `pnpm@10.18.0` set that package manager's shim default without replacing the defaults for Bun, Yarn, or npm. `--unset` clears all defaults unless scoped.
- `vp env default <version>` installs the selected versions before it saves them, so a failed download leaves the previous defaults unchanged. Use `--no-install` to save the defaults and download them on first use.
- `vp env default <lts|latest>` and package-manager dist-tags such as `pnpm@latest` or `pnpm@latest-10` re-resolve on each use, so the default follows the tag, including new majors for `latest`. Other versions and ranges, such as `24` or `pnpm@10`, resolve to an exact version when set.
- `vp env default system` uses the Node.js of your system in directories without a project version. See [System Node.js as the Default](#system-node-js-as-the-default).
- `vp env pin` shows or writes project pins. Node.js pins use the current directory. Package-manager pins use the workspace root `package.json`, or the current project `package.json` outside a workspace. Pinning both components can update two different files.

  Existing `.node-version` and top-level `packageManager` fields keep being updated for compatibility. An existing `.nvmrc` is updated when it is the effective Node source in the current directory. Its comments and other non-version content are preserved. Otherwise Vite+ writes the matching `devEngines` entry.

  Vite+ asks for confirmation before changing an existing pin when stdin is a terminal. With non-terminal stdin or `--force`, it updates the pin without reading a reply.

  Use `--target node-version`, `--target nvmrc`, `--target dev-engines`, or `--target package-manager` to choose the pin source explicitly. This does not change the project directory. Package-manager output shows the file path relative to the current working directory and the field that was updated, or the target before an existing overwrite prompt. Pinning in a child directory does not modify an inherited `.nvmrc`.

- `vp env unpin` (alias for `vp env pin --unpin`) removes both effective pins by default. Append a selector to remove one. Node.js removal uses the current directory. Package-manager removal uses the workspace root manifest, or the current project manifest outside a workspace. `--target` selects the pin source within that scope. The output identifies the removed package-manager field, or the fields checked when no matching pin is found. Lower-priority declarations are not deleted.
- `vp env use` activates the complete project environment. Explicit specs override selected components; `--unset` clears both unless scoped.
- `vp env install` installs the complete resolved environment, a selected component, or explicit specs.

  Vite+ caches package managers separately for each registry. With the default npm registry, Vite+ can reuse an older installation of npm, pnpm through version 11, or Yarn Classic if the project pins the version and SHA-512 hash. Vite+ checks the pin against the official archive digest and saves the result beside the installation. This check works offline for the pnpm version and hash built into Vite+. Other versions need registry metadata on first use.

  If Vite+ cannot confirm the older installation, it downloads and verifies the package manager. To prepare for offline use, run `vp env install pm` in the project while online.

- `vp env uninstall` removes the Node.js version resolved from an explicit version or selector, such as `22` or `lts`. A selector resolves against the Node.js release index, not the installed versions, and ranges prefer LTS releases, so prefer an exact version. Package managers require a qualified exact version, such as `pnpm@10.18.0`. This removes all cached copies of that version across registries and integrity hashes. If a [global package](/guide/package-management/global-packages) runs on a removed Node.js version, Vite+ installs that version again when you run the package. The command lists these packages and shows how to reinstall them with another version. It also names the packages from `npm install -g` that it removed with that version.
- `vp env clean` removes unused installs. Use `clean node`, `clean pm`, or a concrete manager. Current and configured-default versions are preserved, and so are the Node.js versions that [global packages](/guide/package-management/global-packages) use, including packages from `npm install -g`. With the default `system`, the Node.js version that Vite+ itself runs on is preserved too. Cleaning Node.js also removes partial downloads left by interrupted installs.
- `vp env exec` runs a command in the resolved environment. Use `--node` and `--package-manager`; `--npm` is an alias for `--package-manager npm@…`.
- `vp node` uses the resolved Node.js runtime and exposes the selected package-manager path to child processes. It runs Node.js as is, so TypeScript files get Node.js type stripping only; [`vpx <file>`](/guide/vpx#running-scripts) runs them on the same runtime with full TypeScript support.

### Inspect

- `vp env current` shows the current resolved environment
- `vp env doctor` runs environment diagnostics. Append `node` to focus on Node.js, `pm` for all package managers, or `npm`, `pnpm`, `yarn`, or `bun` for a specific package manager.
- `vp env which` shows which tool path will be used
- `vp env list` shows managed Node.js versions and package managers installed for regular use. It excludes the copy of pnpm used only by [global CLI setup](/guide/global-cli#install). Use a selector such as `vp env list node` to narrow the output.
- `vp env list-remote` fetches Node.js and all four PM registries concurrently; selectors narrow network work. `--lts` implicitly selects Node.js.

## Project Setup

- Pin a project version with `vp env pin`
- Use `vp install`, `vp dev`, and `vp build` normally
- Let Vite+ pick the right runtime for the project

## Examples

```bash
# Setup
vp env setup                  # Create Node.js and package-manager shims
vp env on                     # Manage Node.js and package managers
vp env off pm                 # Prefer system package managers only
vp env off pnpm               # Prefer system pnpm only
vp env print                  # Print PATH setup for both components

# Manage
vp env pin lts                # Pin Node.js only to an exact version
vp env pin node@26            # Pin Node.js 26 to an exact version
vp env pin lts pnpm@10        # Pin both project components to exact versions
vp env pin pnpm@latest-10     # Pin pnpm to the version of its latest-10 dist-tag
vp env install                # Install the complete resolved environment
vp env use 20 pnpm@10         # Override both components for this shell
vp env use --unset pnpm       # Remove only the pnpm session version
vp env use --unset pm         # Remove all package-manager session versions

# Manage (global)
vp env default lts            # Always use the latest LTS, including new majors
vp env default node@24        # Pin the Node.js default to an exact version
vp env default system         # Use the system Node.js without a project version
vp env default pnpm@10        # Pin the pnpm default to an exact version
vp env clean                  # Remove unused managed Node.js and package manager versions

# Inspect
vp env current                # Show current resolved environment
vp env current --json         # JSON output for automation
vp env which node             # Show which node binary will be used
vp env which npx              # Show pinned package-manager alias when packageManager matches
vp env list                   # Show managed Node.js and package manager versions
vp env list node              # Show only Node.js installations
vp env list-remote --lts      # List only Node.js LTS versions

# Execute
vp env exec --node lts --package-manager pnpm@10 pnpm install
vp env exec node -v           # Use shim mode with automatic version resolution
vp node script.js             # Shorthand: run a Node.js script with the resolved version
vp node -e "console.log(1+1)" # Shorthand: forward any node flag or argument
```

## JSON output

The JSON output for `current`, `list`, and `list-remote` is organized by component. `current --json` returns sibling `node` and `package_manager` objects:

```json
{
  "node": {
    "version": "22.0.0",
    "source": "devEngines.runtime",
    "source_path": "/project/package.json",
    "project_root": "/project",
    "bin_path": "/home/.local/share/vite-plus/js_runtime/node/22.0.0/bin/node",
    "installed": true,
    "mode": "managed"
  },
  "package_manager": {
    "name": "pnpm",
    "version": "10.18.0",
    "source": "packageManager",
    "source_path": "/project/package.json",
    "project_root": "/project",
    "bin_paths": {
      "pnpm": "/home/.local/share/vite-plus/package_manager/pnpm/.cache-v1/10.18.0/r-<key>/pnpm/bin/pnpm",
      "pnpx": "/home/.local/share/vite-plus/package_manager/pnpm/.cache-v1/10.18.0/r-<key>/pnpm/bin/pnpx"
    },
    "installed": true,
    "mode": "managed"
  }
}
```

Here `r-` means the project did not specify an integrity hash. `<key>` represents the registry fingerprint. When the project supplies an integrity hash, new installs use `p-<key>` and the fingerprint also covers that hash.

`list --json` and `list-remote --json` group versions by component and list each version once, even if several registries supplied it. This example shows `vp env list --json` outside a project after a fresh installation.

```json
{
  "node": [{ "version": "24.24.0", "current": false, "default": false }],
  "package_managers": {
    "bun": [],
    "npm": [],
    "pnpm": [],
    "yarn": []
  }
}
```

An empty `pnpm` array is expected after setup. If you run `vp env install pnpm@10.34.10`, `vp env list` then shows `10.34.10` under `pnpm`.

In `vp env list --json`, `current` marks the version Vite+ would select in managed mode. In [system-first mode](#environment-modes), run `vp env current --json` to see whether Vite+ uses a different version from `PATH`. The `default` flag marks the configured default. The list does not record how each version was installed.

To check whether the selected tools are installed, read `node.installed` and `package_manager.installed` in `vp env current --json`. If no package manager is selected, the output omits `package_manager`. Use `vp env current pnpm --json` to check the `pnpm` shim directly.

Selectors omit unselected top-level fields or PM families. Registry listing is all-or-error: Vite+ prints no partial human or JSON result when any selected registry request fails.

## Custom Node.js Mirror

Set `VP_NODE_DIST_MIRROR` to use a mirror for Node.js version lookups and downloads. The default URL depends on your platform.

- macOS, Windows, and glibc Linux use `https://nodejs.org/dist`.
- musl Linux uses `https://unofficial-builds.nodejs.org/download/release`.

```bash
# Install a specific version from your custom mirror
VP_NODE_DIST_MIRROR=https://my-mirror.example.com/nodejs/dist vp env install 22

# Set the global default version using a custom mirror
VP_NODE_DIST_MIRROR=https://my-mirror.example.com/nodejs/dist vp env default lts

# Set it permanently in your shell profile (.bashrc, .zshrc, etc.)
echo 'export VP_NODE_DIST_MIRROR=https://my-mirror.example.com/nodejs/dist' >> ~/.zshrc
```

For firewall rules, see [Network Hosts](/guide/global-cli#network-hosts).

## Node.js Signature Verification

When installing Node.js from the official `nodejs.org` distribution, Vite+ downloads the PGP-signed `SHASUMS256.txt.asc` and verifies it against the bundled Node.js release keys before trusting any checksum. This protects against a tampered `SHASUMS256.txt` paired with a matching malicious archive. The SHA-256 checksum of the downloaded archive is always verified afterward.

If the `SHASUMS256.txt.asc` download fails, for example because a proxy blocks it, Vite+ downloads `SHASUMS256.txt` and its detached signature `SHASUMS256.txt.sig` from the same release directory and verifies them with the same keys. If neither signed file downloads, the install stops and lists each failed file with its HTTP status or network error. Allow these files in your proxy rules, or set `VP_NODE_DIST_MIRROR` to a trusted mirror. An invalid signature stops the install at once: Vite+ does not try the other file and does not fall back to checksum-only verification.

Custom mirrors (`VP_NODE_DIST_MIRROR`) that publish only the plain `SHASUMS256.txt` fall back to checksum-only verification. A mirror that does publish a `.asc` still has its signature verified, and an invalid signature is a hard error.

If a future keyring or certificate issue blocks downloads, set `VP_NODE_SKIP_SIGNATURE_VERIFY` to temporarily bypass PGP verification. The SHA-256 checksum is still verified, and Vite+ prints a warning when the signature check is skipped:

```bash
VP_NODE_SKIP_SIGNATURE_VERIFY=1 vp env install 22
```

## Replacing nvm or fnm

`vp env` can replace [nvm](https://github.com/nvm-sh/nvm) and [fnm](https://github.com/Schniz/fnm) for Node.js version management. It reads the version files that those tools use, so existing projects need no changes. The `vp env` commands do not run Node.js themselves, so projects that use older releases, such as Node.js 16 or 18, also work.

### Similarities between nvm or fnm and Vite+

- `.nvmrc` and `.node-version` files work as they are. Vite+ also reads `engines.node` and `devEngines.runtime` in `package.json`. See [Node.js Selection](#node-js-selection) for the order of these sources.
- An `.nvmrc` file can contain an exact version such as `18.20.8` or `v18.20.8`, a major version such as `18`, an LTS alias such as `lts/*` or `lts/hydrogen`, or `node` for the latest release. Vite+ ignores `system`, `default`, and `iojs`, and then checks the next source.
- You do not need a directory-change hook, such as `fnm env --use-on-cd` or an nvm auto-use script. The `node`, `npm`, and `npx` shims select the version for the current directory each time they run. An editor or a script gets the same version when the shim directory is on its `PATH`.
- When a shim needs a version that is not installed, Vite+ installs it. To install a version in advance, use `vp env install`.

### Command Equivalents

| Task                               | nvm                        | fnm                               | Vite+                               |
| ---------------------------------- | -------------------------- | --------------------------------- | ----------------------------------- |
| Install a version                  | `nvm install 18`           | `fnm install 18`                  | `vp env install 18`                 |
| Use a version in the current shell | `nvm use 18`               | `fnm use 18`                      | `vp env use 18`                     |
| Set the default version            | `nvm alias default 18`     | `fnm default 18`                  | `vp env default 18`                 |
| Use the system Node.js by default  | `nvm alias default system` | `fnm default system`              | `vp env default system`             |
| Pin the project version            | Edit `.nvmrc`              | Edit `.node-version`              | `vp env pin 18`                     |
| Show the current version           | `nvm current`              | `fnm current`                     | `vp env current`                    |
| List installed versions            | `nvm ls`                   | `fnm list`                        | `vp env list node`                  |
| List available versions            | `nvm ls-remote`            | `fnm list-remote`                 | `vp env list-remote node`           |
| Run a command with a version       | `nvm exec 18 node app.js`  | `fnm exec --using=18 node app.js` | `vp env exec --node 18 node app.js` |
| Show the path of `node`            | `nvm which current`        |                                   | `vp env which node`                 |
| Uninstall a version                | `nvm uninstall 16.20.2`    | `fnm uninstall 16.20.2`           | `vp env uninstall 16.20.2`          |

`vp env use` changes only the current shell, and it needs the shell setup from `vp env setup`. In Command Prompt, use `vp-use` instead. See [Setup](#setup).

`vp env pin` updates an existing `.nvmrc` or `.node-version` file. See [Manage](#manage) for the other pin targets.

### Migrating from nvm or fnm

1. Install the Vite+ global CLI. See [Install `vp` Globally](/guide/#install-vp-globally).
2. Make sure that Vite+ manages Node.js:

   ```bash
   vp env on node
   ```

3. Remove the lines that load nvm or fnm from your shell profile, such as `~/.zshrc`, `~/.bashrc`, or the PowerShell `$PROFILE`. These lines put the `node` of nvm or fnm before the Vite+ shims on `PATH`. For example:

   ```bash
   # nvm
   export NVM_DIR="$HOME/.nvm"
   [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"

   # fnm
   eval "$(fnm env --use-on-cd)"
   ```

4. Open a new terminal and run `vp env doctor node`. In its `PATH` section, the `node` line must show the Vite+ shim. A warning such as `node ~/.nvm/... (not vp shim)` means that another `node` still comes first.
5. In each project, run `node -v` to check the selected version.
6. Install the global command-line tools that you need again with [`vp install -g`](/guide/package-management/global-packages). Packages that you installed with `npm install -g` under nvm or fnm stay in the directories of those tools.
7. After you check your projects, you can uninstall nvm or fnm.

### Older Node.js Releases

`vp env` can install a Node.js release when the Node.js project publishes a binary for your operating system and CPU architecture.

Package managers and other tools that you run keep their own Node.js requirements.
