# RFC: Rolldown nightly builds

- Workflow: [`rolldown-nightly.yml`](../.github/workflows/rolldown-nightly.yml)

## Summary

Build Vite+ against the latest commit on Rolldown's `main` branch every night, and publish the result as an installable preview: `vite-plus@0.0.0-commit.<sha>`. A test suite outside this repository can install that version and report a Rolldown regression before Rolldown releases it.

One draft pull request from the `nightly/rolldown` branch carries the build. Nobody merges it. Each run replaces its single commit.

## Problem

Vite+ picks up a Rolldown release through the [daily upgrade](../.github/workflows/upgrade-deps.yml), which waits until Vite and tsdown accept that release. Rolldown 1.3.0 reached `main` after 26 days, and 1.4.0 after 6 days. A regression that only shows up in Vite+ surfaces after the Rolldown release, so users wait for another release to get the fix.

Projects that use plain Rolldown can test a commit today: Rolldown publishes each push to `main` on [pkg.pr.new](https://pkg.pr.new). Vite+ users cannot do the same with a dependency override, because Vite+ does not load the `rolldown` npm package:

- `packages/core` bundles the JavaScript of Rolldown.
- `packages/cli/binding` compiles the Rust crates of Rolldown into the Vite+ native binding.

Testing a Rolldown commit in Vite+ requires a full build from source. This RFC moves that build into one scheduled workflow, so a consumer installs a package instead of compiling Vite+ in its own CI.

## How it works

```mermaid
flowchart TD
  rd["Rolldown main<br>(pkg.pr.new builds each push)"]
  subgraph nightly["rolldown-nightly.yml, 22:17 UTC"]
    resolve["resolve<br>find the commit, skip if unchanged"]
    build["build<br>pin, sync, compile, unit tests<br>(read-only)"]
    publish["publish<br>check and apply the patch<br>(app token)"]
    report["report<br>open, update, or close one issue"]
  end
  pr["draft PR from nightly/rolldown<br>(one commit on top of main)"]
  preview["publish-preview.yml<br>build 8 platforms"]
  register["publish-preview-register.yml<br>publish to the registry bridge"]
  bridge["vite-plus@0.0.0-commit.&lt;sha&gt;"]
  consumer["external test suite"]

  rd --> resolve --> build -->|"nightly.patch"| publish --> pr
  build -.-> report
  publish -.-> report
  pr -->|"preview-build label"| preview --> register --> bridge --> consumer
```

### 1. Resolve the commit

The build needs the native binding of Rolldown for the same commit, and Rolldown CI takes about 30 minutes to publish it. The `resolve` job therefore asks pkg.pr.new for the latest published commit of `main` and reads the SHA from the `x-commit-key` response header.

A scheduled run stops here if `nightly/rolldown` already contains that commit and the registry bridge serves its preview.
A manual run can build a chosen commit, for example to bisect a regression or to test a Rolldown fix. It publishes from a second pull request, `nightly/rolldown-manual`, and does not touch the issue from [step 4](#4-report). `nightly/rolldown` therefore only moves to the latest commit of Rolldown `main`.

### 2. Pin and build

`upgrade-deps.ts --rolldown-commit <sha>` changes the versions that must move together with Rolldown:

| Dependency                       | Nightly version       | Reason                                                                                              |
| -------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------- |
| Rolldown                         | the resolved commit   | Subject of the test                                                                                 |
| Vite                             | latest stable release | The release that users get next to the new Rolldown                                                 |
| tsdown, `@tsdown/*`              | latest release        | Bundles `rolldown-plugin-dts`, which depends on Rolldown's API                                      |
| oxc-node                         | `main`                | Compiles against the Oxc version that Rolldown selects; its releases can be weeks behind Rolldown's |
| Oxc crates and `@oxc-project/*`  | Rolldown's versions   | `sync-remote` already copies them                                                                   |
| Vitest, Oxlint, Oxfmt, all other | unchanged             | Keep a failure attributable to Rolldown                                                             |

The script then runs the steps of a normal upgrade: install, `tool sync-remote`, dedupe, and the sync of bundled dependencies. `build-upstream` compiles the Linux x64 target with the `ci` profile, and the job runs the unit tests.

No AI step repairs a failed build. The nightly measures whether `main` of Vite+ builds with `main` of Rolldown, and a repair would hide the answer.

Three parts of the existing pipeline assumed a Rolldown release. This RFC changes them:

- **Cargo dependencies.** The vendored Rolldown crates inherit from the root `Cargo.toml`. `sync-remote` copied the Oxc versions only, so a new Rolldown crate or registry dependency broke `cargo` until somebody added it by hand. It now adds each dependency that a Rolldown crate inherits and raises a requirement that is older than Rolldown's. It keeps the features of the root manifest and each requirement with an operator, such as `walkdir = "=2.5.0"`. The daily upgrade uses the same code.
- **Native binding for the build.** The JavaScript build of Vite+ runs Rolldown. `download-rolldown-binaries` fetched the binding from npm by the version in the Rolldown source, and an unreleased commit still has the version of the last release. The action now reads `"preview": true` from `.upstream-versions.json` and downloads the binding of the pinned commit from pkg.pr.new. Only a nightly build sets that field.
- **Upgrade script.** `upgrade-deps.ts` selected new versions for all dependencies at once. It can now update the subset in the table.

### 3. Publish through a pull request

The registry bridge accepts packages from `publish-preview-register.yml` on `main` only. That workflow requires an open pull request with the `preview-build` label. The nightly uses this path and adds no second publisher:

1. Apply the patch on top of `main` and update the `nightly/rolldown` pull request.
2. Remove the `preview-build` label and add it again. `publish-preview.yml` starts on the `labeled` event, which GitHub does not send for a label that is already present.
3. `publish-preview.yml` builds all platforms, and `publish-preview-register.yml` publishes them. The two workflows take about 40 minutes.

The branch name is fixed, and its head is the last commit that built and passed the unit tests. A failed night leaves the branch as it was.

`ci.yml` and `vp-binary-size.yml` skip both branches. The nightly already runs a build and the unit tests, and the full matrix would compete with other pull requests for runners. Add the `test: e2e` label to the pull request to also run the ecosystem tests on each nightly.

### 4. Report

The `report` job keeps at most one open issue, with the `rolldown-nightly` label:

| Result                                               | Action                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| A job failed                                         | Open or comment, with the Rolldown changes since the last good run |
| The previous nightly built, but has no preview       | Open or comment; the next scheduled run requests the preview again |
| The build passed, and the previous preview is served | Comment and close the issue                                        |

The second row covers a failure on another platform, such as Windows. `publish-preview.yml` finishes after the nightly workflow ends, so the next scheduled run checks its result.

A failed nightly means one of two things: Rolldown has a regression, or Vite+ must adapt to a change in Rolldown or Oxc. In the second case, the fix can go to `main` when it also works with the current Rolldown release. Otherwise it waits for the upgrade pull request of the next Rolldown release, and the issue shows the work ahead of time.

## Consumer contract

A consumer pulls the nightly. This repository does not need to know which suites use it.

1. Read the head commit of the `nightly/rolldown` branch:

   ```bash
   sha=$(git ls-remote https://github.com/voidzero-dev/vite-plus refs/heads/nightly/rolldown | cut -f1)
   ```

2. Check that the bridge serves the commit. A `404` means that the preview is still in progress or failed; keep the previous version in that case.

   ```bash
   curl -fsS -o /dev/null "https://registry-bridge.viteplus.dev/vite-plus/0.0.0-commit.$sha"
   ```

3. Install the build as described in [Preview Builds](../docs/guide/upgrade.md#preview-builds): `VP_PR_VERSION=$sha` for the global `vp`, and `0.0.0-commit.$sha` through the bridge registry for a project.

4. Record the Rolldown commit next to the test result:

   ```bash
   curl -fsS "https://raw.githubusercontent.com/voidzero-dev/vite-plus/$sha/packages/tools/.upstream-versions.json" | jq -r .rolldown.hash
   ```

Do not commit a nightly version to a project. The bridge deletes a commit build after 90 days.

### Find the cause of a failure

Run the same project against three builds:

| Latest Vite+ release | Plain Rolldown at the nightly commit | Vite+ nightly | Look at                                                  |
| -------------------- | ------------------------------------ | ------------- | -------------------------------------------------------- |
| pass                 | fail                                 | fail          | Rolldown                                                 |
| pass                 | pass                                 | fail          | Vite+ `main`, or the integration of Rolldown in Vite+    |
| fail                 | any                                  | fail          | The project or the environment; the nightly adds no data |

The plain Rolldown column needs a project that can build without Vite+. Freeze that project at a known commit, so that only Rolldown changes between runs.

If the second row applies, the preview of a recent Vite+ pull request separates the two causes: it contains Vite+ `main` with the released Rolldown.

## Security

The `build` job runs upstream code that nobody in this repository reviewed. It has a read-only token and no secrets. It can write to the Actions cache of `main`, as the daily upgrade can.

The `publish` job holds the app token. It receives a patch from the `build` job and does not install or run anything from it. The job accepts changes to seven files that contain pins, lockfiles, and generated types. It rejects a patch that touches any other file, so upstream code cannot change a workflow or a script in this repository.

The preview packages contain unreleased Rolldown code, like each Rolldown build on pkg.pr.new. They stay on the registry bridge and never reach npm.

A fork cannot use the branch name to skip CI. The condition in `ci.yml` also checks that the head repository is this one.

## Cost

Each night uses one Linux build with unit tests, plus one preview build of 8 platforms. The schedule runs the nightly before the daily upgrade at 00:00 UTC.

A preview saves a native build cache of 20 to 25 MB per platform in the scope of its pull request. Other pull requests free their caches when they close. The nightly pull request stays open, so the `publish` job deletes the caches of the previous preview.

## Limits

- **Oxc API changes.** An Oxc upgrade in Rolldown can change the AST that Vite+ Rust code uses. The nightly fails until someone adapts Vite+. Of 27 Rolldown upgrades since June 2026, 12 pull requests also changed Vite+ Rust code or build scripts.
- **oxc-node.** The nightly fails between an Oxc upgrade in Rolldown and the matching upgrade in oxc-node, which took about 7 hours for Oxc 0.163.
- **Cargo features.** `sync-remote` does not change the features of a dependency that the root manifest already declares. A crate that needs a new feature fails to compile.
- **Rust toolchain.** The nightly keeps the toolchain of Vite+. It fails if Rolldown needs a newer one.
- **Vite patches.** `brand-vite` fails when a new Vite release changes a patched line. The daily upgrade has the same limit.
- **One run per day.** The nightly tests the last commit of a day. The issue links the range of Rolldown commits, and manual runs can bisect it. Wait for each preview before the next manual run, because a new label cancels the preview build in progress.

## Alternatives

**Inject the Rolldown preview with an npm override.** Vite+ does not resolve `rolldown` from `node_modules`, so the override has no effect.

**Build Vite+ in the CI of each consumer.** Each consumer would maintain the source sync, the Rust toolchain, and the fixes for upstream changes.

**Extend `upgrade-deps.yml`.** That workflow selects releases, updates every dependency, and lets an AI step repair the result. Its pull request is meant to be merged. A second mode would mix two goals in one branch.

**Publish from the nightly workflow.** The registry bridge would have to trust a second workflow that runs unreleased upstream code.

**Open a new pull request each night.** This removes the label toggle and frees the caches, but creates about 365 pull requests per year.

**Use Vite `main`.** Vite adopted Rolldown 1.5.0 on `main` on the day of the Vite release that contains it, so Vite `main` gives little lead time. It also adds a second moving part to each failure. [vite-ecosystem-ci](https://github.com/vitejs/vite-ecosystem-ci) already tests Vite `main` with Rolldown `main`.

**Notify consumers with `repository_dispatch`.** This gives a faster start than polling, but needs a token for each consumer. A consumer that runs once per day gains nothing from it.

## Rollout

1. Merge the workflow. GitHub runs `schedule` and `workflow_dispatch` only for workflows on the default branch. A pull request that changes the workflow runs the `resolve` and `build` jobs, so a reviewer can check the patch before the merge.
2. Start a manual run and check the pull request, the preview, and the issue handling.
3. Point the first external suite at `nightly/rolldown`.

## Open questions

- Who triages the `rolldown-nightly` issue, and who reports a confirmed regression to Rolldown?
- Is the unit test gate enough, or should the nightly always run the ecosystem tests (`test: e2e`)?
