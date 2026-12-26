<script setup lang="ts">
import { nextTick, onMounted, onUnmounted } from 'vue';

function openTarget() {
  let target: HTMLElement | null;
  try {
    target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
  } catch {
    return;
  }
  if (!target?.closest('details')) return;

  for (let details = target.closest('details'); details; details = details.parentElement?.closest('details') ?? null) {
    details.open = true;
  }

  // VitePress cannot measure a heading inside closed details. Correct the scroll after revealing it.
  requestAnimationFrame(() => {
    if (!target.isConnected) return;
    target.scrollIntoView({ block: 'start' });
  });
}

function onAnchorClick(event: MouseEvent) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  // Clicking the current hash again does not emit hashchange.
  if (link?.href === location.href) openTarget();
}

onMounted(async () => {
  window.addEventListener('hashchange', openTarget);
  document.addEventListener('click', onAnchorClick);
  await nextTick();
  openTarget();
});

onUnmounted(() => {
  window.removeEventListener('hashchange', openTarget);
  document.removeEventListener('click', onAnchorClick);
});
</script>

# Global CLI

The global CLI is a standalone `vp` binary for machine-level runtime and package management. It includes a Vite+ toolchain, does not require Node.js to be installed first, and can be used without adding `vite-plus` to a project.

Choose the global CLI when you want one command available across projects for any combination of:

- managing Node.js and package-manager versions
- selecting and downloading package managers
- installing dependencies and running package binaries
- running `package.json` scripts and cached workspace tasks
- using the Vite+ frontend toolchain without pinning it in every project

Installing the global CLI does not require you to adopt the project-local package. You can use it only for runtime management, package management, and the task runner if that is all you need.

## Install

::: code-group

```bash [macOS / Linux]
curl -fsSL https://vite.plus | bash
```

```powershell [Windows]
irm https://vite.plus/ps1 | iex
```

:::

On Windows, you can instead download and run [`vp-setup.exe`](https://setup.viteplus.dev).

For macOS and Linux, see the [Homebrew tap guide](/guide/homebrew) for installation instructions.

If your firewall restricts outbound connections, see [Network Hosts](#network-hosts).

By default, the installer uses the Node.js version pinned in the Vite+ repository's [`.node-version`](https://github.com/voidzero-dev/vite-plus/blob/main/.node-version) to install its JavaScript dependencies. Each Vite+ release embeds this version at build time. Development and CI use the same file, which the dependency-upgrade workflow keeps up to date. CI integrations can select another compatible version through [`VP_SETUP_NODE_VERSION`](#vp-setup-node-version).

After installation, open a new shell and run:

```bash
vp help
```

When you enable environment management during installation, Vite+ records managed mode for Node.js and the npm, pnpm, Yarn, and Bun shims. Run `vp env off` to prefer system tools, or scope the change with `vp env off node` or `vp env off pm`.

::: details Environment Variables & Options

The Vite+ installers (`vp-setup.exe`, `install.ps1`, and `install.sh`) and the CLI use the environment variables below for installation, runtime configuration, and child tools.

### Installation Variables

These variables control the installer scripts and the standalone Windows installer (`vp-setup.exe`).

#### `VP_VERSION`

- **Purpose**: Version to install
- **Default**: `latest`
- **CLI equivalent**: `--version`
- **Note**: Vite+ 0.2.x and earlier do not support the split directory layout. The installer always puts these releases in the monolithic root (`VP_HOME` or `~/.vite-plus`). This rule also applies to a fresh machine. The installer checks the downloaded binary and prints a notice.
- **Example**:

  ```bash
  # Unix
  curl -fsSL https://vite.plus | VP_VERSION=1.2.3 bash
  ```

  ```powershell
  # PowerShell
  $env:VP_VERSION = "1.2.3"; irm https://vite.plus/ps1 | iex
  ```

#### `VP_SETUP_NODE_VERSION`

- **Purpose**: Select the Node.js version used to install the global CLI's JavaScript dependencies. CI integrations such as [`setup-vp`](/guide/ci#node-js-during-installation) set this variable to reuse the project's runtime.
- **Values**: An exact version, a version range, or an alias such as `22.23.1`, `22`, `^22.18.0`, `lts`, or `latest`. The installer resolves the value once to an exact version.
- **Default**: Unset or empty. [Homebrew setup](/guide/homebrew#first-use) in system-first mode prefers a compatible system Node.js. Otherwise, the installer uses the embedded version. Project files, `VP_NODE_VERSION`, session overrides, and the user-level default do not affect this choice.
- **Compatibility**: The resolved version must meet the Node.js requirements of both the global CLI and its pinned `pnpm`. Otherwise, the installer uses the embedded default. An invalid or unresolvable value causes an error.
- **Scope**: Initial dependency installation only. This variable does not set a project pin, session override, or global default. [`vp upgrade`](/guide/upgrade#global-vp) does not use this variable.

#### `VP_SETUP_NODE_VERSION_FILE`

- **Purpose**: Optional output file for integrations that need the exact version resolved from `VP_SETUP_NODE_VERSION`.
- **Contents**: The resolved version, such as `22.23.1`, written after successful dependency installation. If compatibility requires the embedded default for installation, the file still contains the requested version's resolution.
- **Default**: Unset (write no file). The installer also writes no file when `VP_SETUP_NODE_VERSION` is unset or empty, or when dependency installation is skipped.

`setup-vp` manages this file automatically. Use its Node.js inputs to configure CI jobs.

#### `VP_SETUP_SKIP_INSTALL_LOCKFILE`

Set this variable to `1` to recover from a lockfile-related error during global CLI installation or `vp upgrade`. All other values, including unset or empty, keep the published installation lockfile enabled.

The installer prints a warning and resolves dependencies without reading or recovering the installation lockfile. The requested CLI version stays pinned, but its dependency versions can differ from the release lockfile. Registry, authentication, and proxy settings remain in effect. This option does not affect project installations such as `vp install`.

```bash
# Retry installation without the bundled lockfile.
curl -fsSL https://vite.plus | VP_SETUP_SKIP_INSTALL_LOCKFILE=1 bash

# Or retry an upgrade, including the currently installed version.
VP_SETUP_SKIP_INSTALL_LOCKFILE=1 vp upgrade --force
```

```powershell
$env:VP_SETUP_SKIP_INSTALL_LOCKFILE = "1"
try {
  irm https://vite.plus/ps1 | iex
} finally {
  Remove-Item Env:VP_SETUP_SKIP_INSTALL_LOCKFILE
}
```

Keep this override temporary. Later installations and upgrades use the published lockfile again when the variable is unset. To reinstall an affected version with its lockfile, unset the variable and run `vp upgrade <version> --force`.

#### `VP_HOME`

- **Purpose**: Optional pin for the single-root layout. Set it to an absolute path. Vite+ then puts bin, data, cache, config, and state under that directory. The installed CLI reads the same variable. See [Environment](/guide/env).
- **Default**: unset. Vite+ reuses an existing install in `~/.vite-plus` on Unix or `%USERPROFILE%\.vite-plus` on Windows. The directory must contain a `current` link. Otherwise, a fresh install uses the split platform layout shown below.
- **Example**:

  ```bash
  # Unix
  curl -fsSL https://vite.plus | VP_HOME=/opt/vite-plus bash
  ```

  ```powershell
  # PowerShell
  $env:VP_HOME = "D:\vite-plus"; irm https://vite.plus/ps1 | iex
  ```

Fresh split-layout installations use these defaults:

| Directory | macOS and Linux            | Windows                          |
| --------- | -------------------------- | -------------------------------- |
| Data      | `~/.local/share/vite-plus` | `%LOCALAPPDATA%\vite-plus\data`  |
| Bin       | `<DATA>/bin`               | `%LOCALAPPDATA%\vite-plus\bin`   |
| Cache     | `~/.cache/vite-plus`       | `%LOCALAPPDATA%\vite-plus\cache` |
| Config    | `~/.config/vite-plus`      | `%APPDATA%\vite-plus`            |
| State     | `~/.local/state/vite-plus` | `%LOCALAPPDATA%\vite-plus\state` |

On macOS and Linux, absolute `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, and `XDG_STATE_HOME` values override the corresponding base directories. The bin directory follows the data directory.

Low-priority managed shims live in `<DATA>/fallback-bin`, where `<DATA>` is the resolved data directory.

#### `VP_BIN_DIR` / `VP_DATA_DIR` / `VP_CACHE_DIR`

- **Purpose**: Internal absolute directory overrides for integrations that must pin a split install. Set all three variables together. The installer rejects an incomplete group. Vite+ ignores the group when `VP_HOME` is set or when it reuses an existing `~/.vite-plus` install.
- **Default**: unset (XDG / platform defaults)
- **Persistence**: The generated environment file does not export these variables. An integration that uses them must provide the complete group to each Vite+ process.
- **Example**:

  ```bash
  export VP_DATA_DIR=$HOME/vite-plus-data
  export VP_BIN_DIR=$VP_DATA_DIR/bin
  export VP_CACHE_DIR=$HOME/.cache/vite-plus
  curl -fsSL https://vite.plus | bash
  ```

#### `VP_PM_REGISTRY`

Set `VP_PM_REGISTRY` to select the default registry that Vite+ uses to resolve
and download npm, pnpm, Yarn, and Bun. Project dependencies keep their usual
registry settings.

```bash
VP_PM_REGISTRY=https://npm.corp.example/ vp env install pnpm@10.0.0
```

Vite+ checks `VP_PM_REGISTRY`, then your user `.npmrc`, then the selected
global npm configuration. The default is `https://registry.npmjs.org`.
A scoped registry in a trusted file takes precedence for that scope.

npm can pass the project registry to child processes. For managed downloads,
Vite+ ignores project and workspace `.npmrc` files and all spellings of
`NPM_CONFIG_REGISTRY`, even if you set it yourself.

Set `NPM_CONFIG_USERCONFIG` to select a user file other than `~/.npmrc`.
Vite+ also reads a global file selected by `NPM_CONFIG_GLOBALCONFIG` or
`globalconfig` in the user file. Use the exact uppercase variable names.
Relative paths resolve from the directory where you start Vite+. In CI,
use absolute paths to trusted files outside the checkout.

Vite+ honors registry-scoped `_authToken`, `_auth`, or `username`/`_password`
credentials. Keep secrets in environment variables such as `NPM_TOKEN` and
reference them from your user `.npmrc`. Vite+ skips expansion of `npm_config_*`
variables in any letter case for managed downloads.

```ini
registry=https://npm.corp.example/repository/npm/
//npm.corp.example/repository/npm/:_authToken=${NPM_TOKEN}
```

#### `NPM_CONFIG_REGISTRY`

- **Purpose**: Custom npm registry URL for the Vite+ installer and npm dependencies
- **Default**: `https://registry.npmjs.org`
- **CLI equivalent**: `--registry`
- **Upgrades**: `vp upgrade` uses this registry for both the CLI and the installer's pinned pnpm. An explicit `--registry` takes precedence.
- **Managed package managers**: Use [`VP_PM_REGISTRY`](#vp-pm-registry) or your user `.npmrc` for these downloads.
- **Example**:
  ```bash
  curl -fsSL https://vite.plus | NPM_CONFIG_REGISTRY=https://registry.npmmirror.com bash
  ```

#### `VP_LEGACY_INSTALLER_URL`

- **Purpose**: URL of the fallback script for older binaries that cannot run their own setup. The installer uses this URL only if the matching legacy script is missing from the installer's directory.
- **Default**: `https://viteplus.dev/install-legacy.sh` on macOS and Linux, or `https://viteplus.dev/install-legacy.ps1` on Windows.
- **Example**:
  ```bash
  VP_LEGACY_INSTALLER_URL=file:///opt/vite-plus/install-legacy.sh bash ./install.sh
  ```

#### `VP_NODE_MANAGER`

- **Purpose**: Control Node.js version manager setup during installation.
- **Values**: `yes` or `no`
- **Default**: Auto-detected
- **CLI equivalent**: `--no-node-manager` (inverted)
- **Example**:
  ```bash
  # Skip Node.js manager setup in CI
  curl -fsSL https://vite.plus | VP_NODE_MANAGER=no bash
  ```

#### `VP_PM_MANAGER`

- **Purpose**: Set the management preference for all four package-manager families: npm, pnpm, Yarn, and Bun.
- **Values**: `yes` uses Vite+ management; `no` prefers system tools, with managed tools as a fallback when a system tool is unavailable.
- **Default**: Unset. The installer's combined Node.js and package-manager choice remains the default. With the script installers, setting only `VP_NODE_MANAGER` preserves existing package-manager preferences.

#### `VP_NPM_MANAGER` / `VP_PNPM_MANAGER` / `VP_YARN_MANAGER` / `VP_BUN_MANAGER`

- **Purpose**: Set the management preference for an individual package-manager family. Each variable overrides `VP_PM_MANAGER` for that family.
- **Values**: `yes` or `no`, with the same meaning as `VP_PM_MANAGER`.
- **Default**: Unset (use `VP_PM_MANAGER`, then the combined installer choice, or preserve the existing preference).
- **Example**:

  ```bash
  # Keep system Node.js and package managers, but let Vite+ manage pnpm.
  curl -fsSL https://vite.plus | VP_NODE_MANAGER=no VP_PM_MANAGER=no VP_PNPM_MANAGER=yes bash
  ```

These management variables are installation choices, saved in Vite+'s config. The interactive prompt still controls both Node.js and package managers; explicit package-manager variables override that combined choice. The standalone `vp-setup` installer uses its existing combined option as the default for both variables, in interactive and silent installations alike. In-place upgrades preserve the saved choices. Unrecognized values are ignored. They select management behavior, not package-manager versions, and do not prevent the installer from creating shims. Older releases installed through the legacy installer retain their original behavior.

#### `VP_PR_VERSION`

- **Purpose**: Install a preview build from a pull request or commit SHA
- **Values**: PR number or commit SHA
- **Default**: None
- **Details**: [Global `vp` Preview](/guide/upgrade#global-vp-preview)

#### Development variables

Use `VP_LOCAL_TGZ` and `VP_LOCAL_BINARY` when you develop Vite+ itself. They supply a local `vite-plus.tgz` and `vp` binary. For production installations without public internet access, [use private mirrors](#install-from-private-mirrors).

### Runtime Variables

These variables configure the installed Vite+ CLI. `VP_HOME` (above) also applies at runtime.

#### `VP_NODE_DIST_MIRROR`

- **Purpose**: Node.js distribution mirror URL
- **Default**: `https://nodejs.org/dist` on macOS, Windows, and glibc Linux, or `https://unofficial-builds.nodejs.org/download/release` on musl Linux.
- **Details**: [Custom Node.js Mirror](/guide/env#custom-node-js-mirror)

#### `VP_NODE_VERSION`

- **Purpose**: Override Node.js version
- **Default**: None (auto-detected)
- **Scope**: Runtime commands. For the installer's dependency installation, use [`VP_SETUP_NODE_VERSION`](#vp-setup-node-version).
- **Example**:
  ```bash
  # Run a command with a specific Node.js version
  VP_NODE_VERSION=22 vp env exec node -v
  ```

#### `VP_PACKAGE_MANAGER`

- **Purpose**: Override the selected package manager and version
- **Default**: None (resolved from the project or global default)
- **Format**: `npm|pnpm|yarn|bun@<version>`
- **Example**:
  ```bash
  VP_PACKAGE_MANAGER=pnpm@10.18.0 vp install
  ```

#### `VP_USE_PROJECT_VITE`

- **Purpose**: Let `vp dev`, `vp build`, and `vp preview` run an upstream Vite that overrides the bundled Vite
- **Values**: `1`
- **Default**: None (these commands reject upstream Vite)
- **Details**: [Testing with Upstream Vite](/guide/ci#testing-with-upstream-vite)

#### `VP_NODE_SKIP_SIGNATURE_VERIFY`

- **Purpose**: Skip PGP signature verification of Node.js downloads
- **Values**: Any non-empty value
- **Default**: None (verification enabled)
- **Details**: [Node.js Signature Verification](/guide/env#node-js-signature-verification)

#### `VP_DOWNLOAD_TIMEOUT`

- **Purpose**: Per-request timeout, in seconds, for large downloads such as Node.js runtimes and package-manager tarballs
- **Values**: Positive integer, at most `86400` (24 hours); invalid values are ignored with a warning
- **Default**: `600` (10 minutes)
- **Example**:
  ```bash
  # Allow up to 30 minutes per download on a slow connection
  VP_DOWNLOAD_TIMEOUT=1800 vp env install 22
  ```

#### `VP_SHELL`

- **Purpose**: Specify the current shell
- **Default**: Auto-detected
- **Example**:
  ```bash
  VP_SHELL=bash vp env print
  ```

#### `VP_BYPASS`

- **Purpose**: Bypass the Vite+ shim and use the system tool
- **Values**: Setting this variable, including to an empty string, enables bypass mode. Its value is a `PATH`-style list of additional directories to exclude from the search. The Vite+ bin directory and Vite+ shims are skipped automatically. Another version manager on `PATH` can run the Vite+ shim again when it has no version selected. The shim then skips that manager, or fails and names the directory to exclude.
- **Default**: Unset
- **Example**:
  ```bash
  # Find a system Node.js on PATH, excluding /usr/local/bin.
  VP_BYPASS=/usr/local/bin node -v
  ```

#### Internal variables

Vite+ sets additional `VP_*` variables during shim dispatch and shell integration (recursion guards, active-version records, wrapper flags); do not set them manually.

### Child Process Variables

These variables are set by Vite+ for tools it starts.

#### `VP_USER_AGENT`

`vp`, `vpr`, and `vpx` set `VP_USER_AGENT` to `vp/<version>` for their child processes. The version comes from the CLI that runs the command, even when the global CLI delegates to a project-local `vite-plus`.

Only `vp create` appends `command/create` for its templates and generators. For example, `vp create vue` passes `vp/<version> command/create` to the initializer through its internal `dlx` call. Running `vp dlx create-vue` directly passes only `vp/<version>`.

Split the value on spaces. Read the first field for the CLI version, match `command/create` as a whole field, and ignore unknown fields.

Package managers can replace `npm_config_user_agent` without affecting `VP_USER_AGENT`. Tool shims such as `node`, `npm`, and `npx` preserve an inherited value without creating one.

### TLS/CA Configuration

See [TLS and CA Certificates](/guide/tls) for the trust store that `vp` uses on each platform.

#### `NODE_EXTRA_CA_CERTS`

- **Purpose**: Path to a PEM bundle of extra CA certificates. On every platform, `vp` trusts them together with the system trust store. Node.js adds them to its own default CA list. To trust system CAs in addition to the bundled roots of Node.js, use `--use-system-ca` or set `NODE_USE_SYSTEM_CA=1`
- **Default**: None
- **Example**:
  ```bash
  export NODE_EXTRA_CA_CERTS=/path/to/custom-ca.pem
  ```

#### `SSL_CERT_FILE` / `SSL_CERT_DIR`

- **Purpose**: `SSL_CERT_FILE` is a path to a PEM bundle of CA certificates, and `SSL_CERT_DIR` is a `:`-separated list of certificate directories. On Windows and macOS, `vp` trusts the `SSL_CERT_FILE` certificates together with the system trust store and ignores `SSL_CERT_DIR`. On Linux, both variables replace the system trust store, as in OpenSSL and curl
- **Default**: System trust store

#### `VP_INSECURE_TLS`

- **Purpose**: Disable HTTPS certificate verification
- **Values**: `1`, `true`, `yes`, or `on` (case-insensitive). Other values keep verification enabled
- **Default**: None (verification enabled)
- **Warning**: Diagnostic escape hatch only; do not use in production
- **Example**:
  ```bash
  VP_INSECURE_TLS=1 vp env install 22
  ```

### Logging and Debugging

#### `VP_LOG`

- **Purpose**: Log filter string for `tracing_subscriber`
- **Default**: None
- **Example**:
  ```bash
  VP_LOG=debug vp dev
  VP_LOG=vt=trace vp build
  ```

#### `VP_DEBUG_SHIM`

- **Purpose**: Enable debug output for shim dispatch
- **Values**: Any non-empty value
- **Default**: None
- **Example**:
  ```bash
  VP_DEBUG_SHIM=1 node -v
  ```

### Standard Environment Variables

Vite+ also respects these standard environment variables:

#### Nushell and XDG directories

If you customize `XDG_DATA_HOME` or `XDG_CONFIG_HOME`, set them **before starting Nushell**, through your terminal application, operating system, or parent shell. This is a [Nushell startup requirement](https://www.nushell.sh/book/configuration.html#changing-default-directories); setting them only in `config.nu` or `env.nu` does not configure the running session's startup directories.

Assignments in those files still affect child processes. The Vite+ installer starts a child Nushell to locate its vendor autoload directory, so it can write `vite-plus.nu` to a directory that normal new sessions do not read. Installation can succeed while `vp` remains unavailable in those sessions.

If this happens, open your Nushell configuration with `config nu` and add a `source` line pointing to the installed Vite+ `env.nu` file. For a default fresh macOS or Linux installation without a custom `XDG_CONFIG_HOME`, use:

```nu
source ~/.config/vite-plus/env.nu
```

For a custom `XDG_CONFIG_HOME`, use the absolute path to `<XDG_CONFIG_HOME>/vite-plus/env.nu` as resolved during installation. For an installation under `VP_HOME` or an existing `~/.vite-plus` installation, use `<VP_HOME>/env.nu` or `~/.vite-plus/env.nu` instead. Replace placeholders with actual paths and quote paths containing spaces. Open a new Nushell session and run `vp help` to verify the configuration.

#### Nushell version

Use Nushell 0.112.1 or later. In Nushell, a custom command or alias can have the same name as a built-in command, for example `def update []`. Nushell reads the Vite+ `env.nu` after your configuration. Thus, `env.nu` must call the built-in commands with the [`%` sigil](https://www.nushell.sh/lang-guide/chapters/custom_commands.html#calling-custom-commands), which Nushell 0.112.1 added.

`vp env setup` checks the `nu` on `PATH`. With an earlier Nushell, it writes `env.nu` without the sigil. That `env.nu` still works, but a custom command with the name of a built-in command can stop Nushell at startup with `nu::parser::extra_positional` or a similar parse error. After you upgrade Nushell, run `vp env setup` again.

If you have more than one Nushell installation, make sure that the `nu` on `PATH` during `vp env setup` is the Nushell that you start. A Nushell earlier than 0.112.1 cannot parse an `env.nu` that `vp env setup` wrote for a later version.

#### `CI`

- **Purpose**: Indicates running in CI environment
- **Effect**: Enables silent mode (`--yes`) for installers

#### `NO_COLOR`

- **Purpose**: Disable colored output
- **Effect**: Disables ANSI color codes

#### `HOME` / `USERPROFILE`

- **Purpose**: User home directory
- **Effect**: Base for the existing-install probe (`~/.vite-plus`) and for split platform defaults

### Precedence

1. CLI flags (highest priority)
2. Environment variables
3. Default values (lowest priority)

For example, `VP_VERSION=1.0.0 vp-setup.exe --version 2.0.0` installs version 2.0.0.

:::

### Install from private mirrors

To install the global CLI without public internet access, you need the URLs for a private npm registry and a Node.js mirror. Use a local copy of `install.ps1` or `vp-setup.exe` on Windows, or `install.sh` on macOS and Linux.

On Windows, set `VP_VERSION` to the exact Vite+ version in your registry and replace the example URLs with your mirror URLs.

```powershell
$env:VP_VERSION = "<vite-plus-version>"
$env:NPM_CONFIG_REGISTRY = "https://npm.corp.example/"
$env:VP_NODE_DIST_MIRROR = "https://artifacts.corp.example/nodejs/dist"
.\install.ps1
```

::: details Which files do the mirrors need?

- **npm registry** (`NPM_CONFIG_REGISTRY`). The installer reads the global CLI package for your platform, such as `@voidzero-dev/vite-plus-cli-win32-x64-msvc` for Windows x64. The registry must preserve the published `dist.integrity` and `dist.attestations.provenance.predicateType` fields and serve the tarball at a URL your machine can reach. The bootstrap scripts need read access to this package without credentials from `.npmrc`. The registry must also serve the installer's pinned pnpm and the dependencies for your platform in the global CLI package's `vp-install-lock.yaml`.
- **Node.js mirror** (`VP_NODE_DIST_MIRROR`). The installer expects the Node.js distribution layout, including `index.json`, the archive for your platform, and the checksum files. The `vpNodeVersion` field in the global CLI package specifies the default Node.js version. See [Custom Node.js Mirror](/guide/env#custom-node-js-mirror).

You can also find `vp-install-lock.yaml` next to the `vp` binary in the [release archive](https://github.com/voidzero-dev/vite-plus/releases) for the version you plan to install. At the same release tag, check `PINNED_PNPM_VERSION` in `crates/vp_pm_cli/src/package_manager/bootstrap.rs` to find the pnpm version your mirror must provide.

:::

The development variables `VP_LOCAL_TGZ` and `VP_LOCAL_BINARY` supply only the local build. Setup still needs Node.js, pnpm, and the CLI's dependencies.

If you only need the CLI in your project, you can [install `vite-plus` from a private registry](/guide/ci#offline-ci-with-a-private-registry).

### Homebrew

The [official Homebrew tap](/guide/homebrew) installs the native CLI. First-run setup installs matching JavaScript dependencies in your data directory and sets up your shell, shims, and environment-management preferences. Setup stores its state in your directories without writing to the Homebrew prefix.

Later commands reuse that setup while the installed binary remains unchanged. Generated shims follow Homebrew's public `vp` entrypoint when Homebrew replaces a version. Setup preserves your saved management preferences during this replacement.

To prefer your existing Node.js and package managers during the first run, use:

```bash
VP_NODE_MANAGER=no VP_PM_MANAGER=no vp help
```

You can also run `vp env off` or `vp env on` before installing CLI dependencies. When Node.js is in system-first mode, `vp --version` and `vp -V` skip setup.

In this mode, [Homebrew setup](/guide/homebrew#first-use) uses a compatible system Node.js to run the pinned pnpm. If none is available, it uses the release's pinned Node.js. Other commands can still download missing runtimes or project dependencies.

Use Homebrew to [upgrade](/guide/upgrade#homebrew) or [remove](/guide/implode#homebrew) its package.

`vp env doctor` identifies the Homebrew source, formula name, and binary path. It checks the `vp` command and the user shim directory on `PATH` separately. If only the shim directory is missing, follow its shell setup instructions to enable the shims.

See the [official tap guide](/guide/homebrew) for registry configuration and migration instructions.

## Network Hosts

On Linux, you can copy `install.sh` from a connected machine and run `bash ./install.sh`. For a stable release using npm or pnpm with public registry packages, allow outbound HTTPS to the npm registry and the Node.js host for your platform.

### Setup and everyday use

| Default host                                                                                                    | When you need it                                                                                                              | Override                                                  |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `registry.npmjs.org`                                                                                            | Setup and `vp upgrade` fetch the CLI, pnpm, and dependencies. `vp install`, `vp dlx`, and `vp create` can fetch npm packages. | [`NPM_CONFIG_REGISTRY`](#npm-config-registry)             |
| `registry.npmjs.org`                                                                                            | Vite+ resolves and downloads managed package managers.                                                                        | [`VP_PM_REGISTRY`](#vp-pm-registry) or your user `.npmrc` |
| `nodejs.org` on macOS, Windows, and glibc Linux. `unofficial-builds.nodejs.org` on musl Linux (such as Alpine). | Setup and `vp env` resolve versions such as `lts` and download Node.js.                                                       | [`VP_NODE_DIST_MIRROR`](#vp-node-dist-mirror)             |

`vp env list-remote` lists Node.js and package-manager versions. Use `vp env list-remote node` to query only the Node.js index. [Node.js signature verification](/guide/env#node-js-signature-verification) uses bundled keys and needs no keyserver.

Interactive `vp` commands can check npm for updates even with all tools installed. Vite+ caches the result for 24 hours. Set `VP_NO_UPDATE_CHECK=1` to disable [automatic update checks](/guide/upgrade#automatic-update-checks).

### Hosts for specific features

| Feature                                | Additional hosts                                                           | When you need them                                                                                                                                                                         |
| -------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One-line installer                     | `vite.plus`, `viteplus.dev`                                                | `vite.plus` redirects to `install.sh` or `install.ps1` on `viteplus.dev`. A local copy skips this download. Older binaries may also need the [legacy installer](#vp-legacy-installer-url). |
| Windows standalone installer           | `setup.viteplus.dev`, `github.com`, `release-assets.githubusercontent.com` | The setup page links to GitHub Releases, which redirects to the asset host. You can copy the executable from a connected machine.                                                          |
| Stable [Homebrew tap](/guide/homebrew) | `github.com`, `release-assets.githubusercontent.com`                       | Homebrew fetches the tap and release archive on install or upgrade. CLI setup needs the npm registry and may also need the Node.js host.                                                   |
| [Preview builds](#vp-pr-version)       | `registry-bridge.viteplus.dev`                                             | The bridge serves preview packages. Other dependencies can still come from `registry.npmjs.org`.                                                                                           |
| GitHub templates for `vp create`       | `github.com`, `codeload.github.com`                                        | For templates such as `vite:library`, `degit` resolves the revision on GitHub and downloads the archive from codeload.                                                                     |
| GitLab templates for `vp create`       | `gitlab.com`                                                               | `degit` resolves the revision and downloads the template.                                                                                                                                  |
| Yarn projects                          | `registry.yarnpkg.com`                                                     | Yarn fetches project dependencies here by default. In modern Yarn, set [`npmRegistryServer`](https://yarnpkg.com/configuration/yarnrc#npmRegistryServer) in `.yarnrc.yml` to change it.    |

Project dependencies, generators, and tasks can contact other hosts. Generators can call `api.github.com`. Vite+ disables these lookups for [workspace Bingo generators](/guide/create#run-a-generator) with `--skip-requests`. See [which commands can use the network](/guide/ci#which-commands-can-use-the-network).

For machines without public internet access, see [Install from private mirrors](#install-from-private-mirrors).

## Use It Without a Local Package

The global installation is enough for runtime, package-manager, and task-runner workflows:

```bash
vp env pin lts       # Pin and install Node.js for this project
vp install           # Use the package manager declared by the project
vp run build         # Run a package.json script or configured task
vp dlx create-vite   # Download and run a package binary
```

You do not need a local `vite-plus` dependency to run existing `package.json` scripts. Add the [project-local CLI](/guide/local-cli) when you want the frontend toolchain version recorded in the project's manifest and lockfile.

## Run a Command in Another Directory

Use `vp -C <dir> <command>` to run any `vp` command from another working directory. See [Targeting a package with `-C`](/guide/monorepo#targeting-a-package-with-c) for examples and details.

## Use Both CLIs Together

The global CLI and the project-local `vite-plus` package work together. You keep using the same `vp` command, while each project can choose its own toolchain version.

For development commands such as `vp dev`, `vp build`, `vp test`, and `vp run`, the global CLI delegates to the project's installed version when available:

| Current project                     | Toolchain used by `vp`            |
| ----------------------------------- | --------------------------------- |
| Has `vite-plus` installed locally   | The project's installed toolchain |
| Does not have `vite-plus` installed | The globally installed toolchain  |

In a monorepo, the local installation can be shared at the workspace root. You do not need to install `vite-plus` separately in every package.

For example, if a project has Vite+ version A installed and your global installation is version B, `vp build` uses version A's toolchain. Upgrading the global installation does not change that project's installed toolchain.

Package-manager commands such as `vp install` and `vp add` use the global CLI. Commands for managing your environment or global installation, such as `vp env`, `vp upgrade`, and `vp implode`, also stay with the global CLI regardless of the project's version.

To see which toolchain is selected for your current project, run `vp toolchain`. Use `vp toolchain --global` to inspect the global installation.

## Next Steps

- [Environment](/guide/env) covers Node.js and package-manager selection, pinning, shims, and managed installations.
- [Package Management](/guide/package-management/) covers pnpm, npm, Yarn, and Bun workflows.
- [Run](/guide/run) covers package scripts and cached workspace tasks.
- [Upgrading Vite+](/guide/upgrade) explains global CLI upgrades. See [Update Vite+](/guide/upgrade-project) for project-local upgrades.
- [Removing Vite+](/guide/implode) removes the global binary and its managed data.

::: details Platform support

Prebuilt binaries are distributed for:

- Linux x64 and arm64 with glibc
- Windows x64 and arm64
- macOS x64 and arm64
- Linux x64 and arm64 with musl

If a prebuilt binary is not available for your platform, installation fails with an error. On Alpine Linux, install `libstdc++` before using the managed [unofficial Node.js builds](https://unofficial-builds.nodejs.org/):

```sh
apk add libstdc++
```

:::
