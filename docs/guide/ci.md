# Continuous Integration

Use `voidzero-dev/setup-vp` to install Vite+ in CI. [Cloudflare Workers Builds](#cloudflare-workers-builds) already includes the global `vp` CLI.

## Overview

[`voidzero-dev/setup-vp`](https://github.com/voidzero-dev/setup-vp) provides integrations for GitHub Actions, GitLab CI/CD, Azure Pipelines, and CircleCI. All four install Vite+, can select the project's Node.js version, and can install project dependencies. The GitHub Action, Azure Pipelines template, and CircleCI orb can also cache package-manager data automatically. GitLab CI/CD uses the job's native cache configuration. GitLab CI/CD and CircleCI require Node.js to start the setup runtime.

## setup-vp Versioning

Set `<setup-vp-version>` in each example to an exact version from the [`setup-vp` releases page](https://github.com/voidzero-dev/setup-vp/releases). You can use a commit SHA instead. Do not use the `v1` tag. The `v1` tag no longer receives updates.

Run `vp migrate` to replace exact `voidzero-dev/setup-vp@v1` references in GitHub Actions workflows and composite actions under `.github` with the latest exact release known to your Vite+ version. Existing exact versions and commit SHAs remain unchanged.

## Node.js During Installation

The Vite+ installer uses the Node.js version pinned in the repository's [`.node-version`](https://github.com/voidzero-dev/vite-plus/blob/main/.node-version) by default. Each Vite+ release embeds this version at build time. The dependency-upgrade workflow keeps this pin up to date. With versions that support [`VP_SETUP_NODE_VERSION`](/guide/global-cli#vp-setup-node-version), `setup-vp` can use the project's version for installation too. This avoids a second Node.js download when that version supports both the global CLI and its pinned `pnpm`.

`setup-vp` selects the version before it starts the installer. An explicit Node.js version takes precedence over a version-file input. Without either input, it checks the working directory and its parents using the [project declaration order](/guide/env#node-js-selection). The integration passes the selection through `VP_SETUP_NODE_VERSION`; the installer itself does not read project declarations.

Without a selection, with Node.js management disabled, or when the selected version is incompatible, installation uses the embedded default. Older installers keep their existing behavior. Automatic project discovery does not create a session override, so later commands retain normal directory-based version selection.

The integration handles these installer variables automatically. Configure `node-version` or `node-version-file` in GitHub Actions, GitLab CI/CD, and CircleCI, or `nodeVersion` or `nodeVersionFile` in Azure Pipelines. See the [`setup-vp` documentation](https://github.com/voidzero-dev/setup-vp#inputs) for the complete input reference.

## GitHub Actions

The GitHub Action sets up Vite+, the required Node.js version, and the package manager. This means you usually do not need separate `setup-node`, package-manager setup, dependency installation, or manual dependency caching steps in your workflow.

```yaml [.github/workflows/ci.yml]
- uses: voidzero-dev/setup-vp@<setup-vp-version>
  with:
    node-version: '24'
    cache: true
- run: vp check
- run: vp test
- run: vp build
```

`setup-vp` runs `vp install` by default. If you set `run-install: false`, make sure to add a `vp install` step before running other commands. With `cache: true`, `setup-vp` handles dependency caching for you automatically.

When GitHub Actions restores an older pnpm store after a lockfile change, `setup-vp` can remove unused packages before saving the new cache. This requires pnpm `12.16.0` or later and a full, unfiltered install from a store outside the project. Set `cache-prune: false` to skip pruning. See [Prune the pnpm store](https://github.com/voidzero-dev/setup-vp#prune-the-pnpm-store) for all requirements.

::: tip
`setup-vp` caches package-manager data. To reuse Vite Task results across CI runs, see [GitHub Actions Cache](/guide/github-actions-cache) or [Remote Caching](/guide/remote-caching).
:::

## GitLab CI/CD

Use the reusable `setup-vp` remote template in your GitLab CI/CD configuration. Set the remote URL and `setup-ref` to the same release tag or commit SHA:

```yaml [.gitlab-ci.yml]
include:
  - remote: 'https://raw.githubusercontent.com/voidzero-dev/setup-vp/<setup-vp-version>/gitlab/setup-vp.yml'
    inputs:
      setup-ref: '<setup-vp-version>'

test:
  extends: .setup-vp
  image: node:24
  script:
    - vp check
    - vp test
    - vp build
```

The GitLab CI/CD integration differs from the GitHub Action in a few ways:

- The template requires Node.js to start the setup runtime. Use a Node.js image, as shown above, or otherwise provide Node.js in the job. Use `node-version` or `node-version-file` to select a managed project runtime with `vp env use`.
- Configure dependency caching with the job's GitLab [`cache`](https://docs.gitlab.com/ci/yaml/#cache) keyword.
- Use a Unix-like runner environment with Bash and either `curl` or `wget`.

For advanced configuration and the complete input reference, see the [`setup-vp` GitLab CI/CD documentation](https://github.com/voidzero-dev/setup-vp#gitlab-cicd).

## Azure Pipelines

Use the reusable `setup-vp` step template in your Azure Pipelines configuration. Create a GitHub service connection named `github`, then reference the template from the `setup-vp` repository:

```yaml [azure-pipelines.yml]
resources:
  repositories:
    - repository: setupVp
      type: github
      endpoint: github
      name: voidzero-dev/setup-vp
      ref: refs/tags/<setup-vp-version>

pool:
  vmImage: ubuntu-latest

steps:
  - checkout: self
  - template: azure/setup-vp.yml@setupVp
    parameters:
      setupRef: '<setup-vp-version>'
      nodeVersion: 24.x
      cache: true
      runInstall: true
  - script: vp check
  - script: vp test
  - script: vp build
```

Pin `ref` and `setupRef` to the same tag or commit SHA for strict reproducibility.

The Azure Pipelines template supports Microsoft-hosted Linux, macOS, and Windows agents. `UseNode@1` provides Node.js to start the setup runtime through `bootstrapNodeVersion`. The `nodeVersion` and `nodeVersionFile` parameters select the managed project runtime with `vp env use`. `Cache@2` caches package-manager data.

For advanced configuration and the complete parameter reference, see the [`setup-vp` Azure Pipelines documentation](https://github.com/voidzero-dev/setup-vp#azure-pipelines).

## CircleCI

Use the `setup-vp` [URL orb](https://circleci.com/docs/orbs/use/managing-url-orbs-allow-lists/) in your CircleCI configuration. Ask an organization admin to allow the URL orb prefix `https://raw.githubusercontent.com/voidzero-dev/setup-vp/`, then set the orb URL and `setup-ref` to the same release tag or commit SHA:

```yaml [.circleci/config.yml]
version: 2.1

orbs:
  setup-vp: https://raw.githubusercontent.com/voidzero-dev/setup-vp/<setup-vp-version>/circleci/setup-vp.yml

jobs:
  test:
    docker:
      - image: cimg/node:24.11
    steps:
      - checkout
      - setup-vp/setup:
          setup-ref: <setup-vp-version>
          node-version: 24.x
          cache: true
      - run: vp check
      - run: vp test
      - run: vp build

workflows:
  test:
    jobs: [test]
```

The CircleCI orb differs from the GitHub Action in a few ways:

- The orb requires Node.js to start the setup runtime. Use a Node.js image, as shown above, or otherwise provide Node.js in the job. Use `node-version` or `node-version-file` to select a managed project runtime with `vp env use`.
- With `cache: true`, `restore_cache` and `save_cache` cache package-manager data.
- Use a Linux or macOS executor on CircleCI Cloud with Bash and either `curl` or `wget`.

For advanced configuration and the complete parameter reference, see the [`setup-vp` CircleCI documentation](https://github.com/voidzero-dev/setup-vp#circleci).

## Cloudflare Workers Builds

You can use `vp` directly in your Worker's build, deploy, and preview commands. If your project defines a `build` script or task, set **Build command** to [`vp run build`](/guide/run#built-in-commands-vs-scripts) under [**Settings > Build**](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#build-settings).

For example, if your `build` script is `vp check && vp test run && vp build`, `vp run build` runs all three steps. [`vp build`](/guide/build) runs only the Vite production build.

Cloudflare installs dependencies automatically before the build. To use [`vp install`](/guide/package-management/install) instead, [disable the automatic install](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/#skip-dependency-install) by setting the build variable `SKIP_DEPENDENCY_INSTALL` to `1`. If your project has a committed lockfile, use this **Build command**.

```bash
vp install --frozen-lockfile && vp run build
```

## Testing with Upstream Vite

Projects such as [vite-ecosystem-ci](https://github.com/vitejs/vite-ecosystem-ci) test unreleased Vite versions by replacing `vite` in downstream repositories. To run a Vite+ project on upstream Vite, declare `vite` in the project and override all `vite` dependencies. For example, with pnpm:

```yaml [pnpm-workspace.yaml]
overrides:
  vite: 8.4.6
```

Then set `VP_USE_PROJECT_VITE=1` for the commands that start Vite:

```bash
vp install
VP_USE_PROJECT_VITE=1 vp build
vp test run
vp pack
```

`vp dev`, `vp build`, and `vp preview` run the CLI of the replacement. The override must reach the `vite` dependency inside `vite-plus`, so that your plugins and Vite+ share one Vite package. These three commands reject a partial override. `vp pack` and `vp test` do not check for it: `vp pack` then uses the Rolldown of Vite+, and `vp test` can use either Vite. Bun does not apply overrides to that dependency.

`vp pack` needs no variable. It runs the bundled tsdown with the Rolldown of the replacement, so `pack.plugins` accepts the built-in plugins that you import from `vite`. The replacement must be Vite 8 or later, because older versions do not depend on Rolldown. A warning names a Rolldown version that the bundled tsdown does not support. With `--fail-on-warn` or `pack.failOnWarn`, `vp pack` then fails. Use the output of such an install for tests only, and do not publish it.

## Automatic Version Updates

Dependabot and Renovate can update exact versions in GitHub Actions workflows.

To use [Dependabot version updates](https://docs.github.com/en/code-security/dependabot/dependabot-version-updates/configuring-dependabot-version-updates), add a `github-actions` entry to `.github/dependabot.yml`:

```yaml [.github/dependabot.yml]
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

Dependabot checks `uses:` entries in `.github/workflows` each week.

[Renovate's GitHub Actions manager](https://docs.renovatebot.com/modules/manager/github-actions/) detects `uses:` entries by default. You do not need a package rule for `setup-vp`.

When you use a commit SHA, add the exact release tag in a comment. Renovate uses the comment to find updates:

```yaml
- uses: voidzero-dev/setup-vp@<commit-sha> # <setup-vp-version>
```

These settings apply only to GitHub Actions workflows. For GitLab CI/CD, Azure Pipelines, and CircleCI, update both version values together.

## Simplifying Existing Workflows

If you are migrating an existing GitHub Actions workflow, you can often replace large blocks of Node, package-manager, and cache setup with a single `setup-vp` step.

#### Before:

```yaml [.github/workflows/ci.yml]
- uses: pnpm/action-setup@v6
  with:
    version: 11

- uses: actions/setup-node@v6
  with:
    node-version: '24'
    cache: pnpm

- run: pnpm ci && pnpm dev:setup
- run: pnpm check
- run: pnpm test
```

#### After:

```yaml [.github/workflows/ci.yml]
- uses: voidzero-dev/setup-vp@<setup-vp-version>
  with:
    node-version: '24'
    cache: true

- run: vp run dev:setup
- run: vp check
- run: vp test
```

## Offline CI with a private registry

You can install the [project-local CLI](/guide/local-cli) from a private npm registry such as Verdaccio without public internet access. If Node.js is already installed, you do not need a Node.js download mirror. If you also need `vp env`, see [Install from private mirrors](/guide/global-cli#install-from-private-mirrors).

Set the registry in the project's `.npmrc`. Replace the example URL with your own.

```ini [.npmrc]
registry=https://npm.corp.example/
```

If you mirror packages by hand, run `pnpm list --lockfile-only --depth Infinity --json` to list the project's locked dependencies. Include dev dependencies and use the `os`, `cpu`, and `libc` fields in `pnpm-lock.yaml` to select optional native packages for your platform.

::: tip Prevent package-manager downloads
With `vite-plus` versions `1.6.x` and `1.7.x`, set `VP_ENV_FORBIDDEN=1` before running `vp` to prevent it from downloading the project's pinned package manager. In PowerShell, set it in the same session as the commands below.

```powershell
$env:VP_ENV_FORBIDDEN = '1'
```

This setting disables Vite+'s management of Node.js and package managers. Run `pnpm install` directly because `vp install` requires a managed package manager on these releases.

Starting with `1.8.0`, you can omit the variable when you use only the project-local CLI. It uses the package manager on `PATH`.
:::

On Windows, run these commands in the package that declares `vite-plus`, with the project's pinned pnpm on `PATH` and a committed `pnpm-lock.yaml`.

```powershell
pnpm install --frozen-lockfile
.\node_modules\.bin\vp.cmd check
.\node_modules\.bin\vp.cmd test
```

### Which commands can use the network?

- `vp lint`, `vp fmt --check`, `vp check`, and `vp test` use installed tools. Install any test environment, coverage provider, or browser binary your suite needs in advance. Project configuration, plugins, and tests can make their own requests.
- `vp run` can replay a task from its local cache. On a cache miss the task runs its own command, which may use the network. A configured remote cache also needs network access.
- `vp install`, `vp add`, and `vp dlx` can fetch packages. `vp migrate` can install dependencies. With `vp create`, the template determines the source. For example, `vite:application` uses `create-vite@latest` from the registry and `vite:library` downloads its template from GitHub.
