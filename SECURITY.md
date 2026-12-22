# Vite+ Security Policy

## Report a vulnerability

[Submit a private report on GitHub](https://github.com/voidzero-dev/vite-plus/security/advisories/new). If you are unsure whether an issue is in scope, please report it privately.

Include the exact command, operating system, Vite+ version, Node.js version, and package manager version. Tell us whether you used the global or local CLI, what another party could control, and what happened. Remove secrets and private data from examples and logs.

See [published advisories](https://github.com/voidzero-dev/vite-plus/security/advisories) for affected versions and fixes.

## Trust model

**Run project commands only in workspaces you trust.** Project code runs with your permissions and can access your files, environment variables, and network.

Vite+ trusts the tools on your `PATH`, your shell, and your user configuration. Restrict write access to your Vite+ installation and local tool caches to people and jobs you trust. The [global CLI](https://viteplus.dev/guide/global-cli#use-both-clis-together) can delegate project commands to the workspace's installed `vite-plus` package.

## Inspection and shell completion

- [Shell completion](https://viteplus.dev/guide/env#shell-completion) may read project files to suggest task names. Pressing Tab must not launch the project's CLI or run project code.
- The global CLI must not run project code to display `vp help` or `vp --help`, or to read package metadata for `vp --version`. First-use setup and version checks may access the network or run installed tools.
- Command-specific help and `vp toolchain` may use the local CLI. Use [`vp toolchain --global`](https://viteplus.dev/guide/upgrade#show-the-toolchain) to inspect the global installation.

## Managed tools and global commands

A project can select npm, pnpm, Yarn, or Bun and specify versions for both the package manager and Node.js. **Project registry settings must not redirect downloads of Vite+ itself or the runtimes and package managers it manages.** This applies even when a project command triggers the download.

For example, `vp install` may first download pnpm and then run it. Vite+ uses your [managed tool settings](https://viteplus.dev/guide/env#package-manager-selection) to obtain pnpm. Once running, pnpm uses the project's registry settings to install dependencies.

| Command                         | Expected behavior                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `vp env` and tool shims         | Select, install, or launch tools. `vp env pin` can edit project files. `vp env setup` can update shell profiles. |
| `vp upgrade`, `vp implode`      | Update or remove the global installation. `vp implode` can also delete managed tools, settings, and caches.      |
| `vp install -g`, `vp update -g` | Install packages for use across projects. These packages can run lifecycle scripts.                              |

## Project commands

| Command                                                                                                                         | What the command can do                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp dev`, `vp preview`, `vp build`, `vp pack`, `vp test`                                                                        | Load configuration and plugins, run project code, or serve files. Limit access to development and preview servers.                                      |
| `vp check`, `vp lint`, `vp fmt`                                                                                                 | Load plugins and evaluate [dynamic configuration](https://viteplus.dev/guide/check#reading-the-config), even when checking files without changing them. |
| `vp run`, `vpr`, `vp staged`                                                                                                    | Run scripts, tasks, and their dependencies. Listing dynamic tasks can load project configuration.                                                       |
| `vp exec`, `vp node`, `vp env exec`                                                                                             | Run the selected command or script. `vp exec` searches local binaries before `PATH`.                                                                    |
| [`vp dlx`](https://viteplus.dev/guide/package-management/dlx)                                                                   | Fetch and run a package using the selected package manager's registry settings.                                                                         |
| [`vpx`](https://viteplus.dev/guide/vpx)                                                                                         | Run scripts and package binaries. Global `vpx` can download a missing command. Local `vpx` requires an installed binary for a bare command name.        |
| `vp install`, `vp add`, `vp update`, `vp rebuild`, and other [package commands](https://viteplus.dev/guide/package-management/) | Use project settings and run scripts according to the selected package manager's rules.                                                                 |
| `vp pm`                                                                                                                         | Delegate to the package manager. Check the target registry and account before publishing or changing access.                                            |
| `vp create`                                                                                                                     | Run generators, write files, and install dependencies. Trust the template source and target workspace.                                                  |
| `vp config`, `vp hooks`                                                                                                         | Write agent instructions or configure Git to run project hooks during later Git operations.                                                             |

### Migration

[`vp migrate`](https://viteplus.dev/guide/migrate-rules#after-the-migration) can rewrite files, install dependencies, run project lifecycle scripts, and invoke external migration tools through `vp dlx`. Project settings such as `registry` in `.npmrc` can determine where the package manager fetches these tools.

Non-interactive migration can accept these steps automatically. Build approvals apply to dependency installation scripts. They do not restrict migration tools or the project's own scripts.

## Caches and CI

`vp run` can restore output files and replay terminal logs. `vp cache clean` clears the local task cache. Trust the [remote cache](https://viteplus.dev/guide/remote-caching) service and its writers. Keep secrets out of cached files and logs.

Run untrusted contributions in isolated jobs without privileged credentials or write access to caches used by trusted jobs.

## What is in scope?

Please report cases where Vite+ crosses a trust boundary.

- Shell completion or a metadata-only check runs project code.
- A repository redirects a managed tool download or bypasses a required integrity check.
- Vite+ reuses a cached package manager from a registry the user has not authorized for that download.
- Vite+ sends credentials to an unintended recipient.

Expected project script execution and use of project registries for dependencies or migration tools are generally out of scope. The same applies to tampering by someone who already controls the installation. If Vite+ gives that party additional access or bypasses a documented protection, please report it.
