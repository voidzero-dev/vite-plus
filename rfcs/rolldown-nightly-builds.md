# RFC: Rolldown nightly builds

- Workflow: [`rolldown-nightly.yml`](../.github/workflows/rolldown-nightly.yml)

## Summary

Build Vite+ against the `main` branches of Rolldown and Vite every night, run the ecosystem tests on the result, and publish it as an installable preview: `vite-plus@pr-<n>`. A test suite outside this repository can install that preview and report a regression in Rolldown or Vite before the release.

One draft pull request from the `nightly/rolldown` branch carries the build. Nobody merges it. Each run replaces its single commit.

## Problem

Vite+ picks up a Rolldown release through the [daily upgrade](../.github/workflows/upgrade-deps.yml), which waits until Vite and tsdown accept that release. Rolldown 1.3.0 reached `main` after 26 days, and 1.4.0 after 6 days. A regression that only shows up in Vite+ surfaces after the Rolldown release, so users wait for another release to get the fix.

Projects that use plain Rolldown can test unreleased code today: Rolldown publishes builds of `main` on [pkg.pr.new](https://pkg.pr.new). Vite+ users cannot do the same with a dependency override, because Vite+ does not load the `rolldown` npm package:

- `packages/core` bundles the JavaScript of Rolldown.
- `packages/cli/binding` compiles the Rust crates of Rolldown into the Vite+ native binding.

The same applies to Vite: `packages/core` bundles it from source.

Testing a Rolldown or Vite commit in Vite+ requires a full build from source. This RFC moves that build into one scheduled workflow, so a consumer installs a package instead of compiling Vite+ in its own CI.

## How it works

```mermaid
flowchart TD
  rd["Rolldown main<br>(newest pkg.pr.new build)"]
  vite["Vite main<br>+ changes from rolldown-canary"]
  other["oxc-node main<br>tsdown latest"]
  patches[".github/nightly-patches<br>(Vite+ changes for unreleased code)"]
  subgraph nightly["rolldown-nightly.yml, 22:17 UTC"]
    resolve["resolve<br>select each version, skip if unchanged"]
    build["build<br>patch, pin, sync, compile, unit tests<br>(read-only)"]
    publish["publish<br>check and apply the changes<br>(app token)"]
    report["report<br>open, update, or close one issue"]
  end
  pr["draft PR from nightly/rolldown<br>(one commit on top of main)"]
  preview["publish-preview.yml<br>build 8 platforms"]
  register["publish-preview-register.yml<br>publish to the registry bridge"]
  e2e["e2e-test.yml<br>ecosystem tests on Linux and Windows"]
  bridge["vite-plus@pr-&lt;n&gt;"]
  consumer["external test suite"]

  rd --> resolve
  vite --> resolve
  other --> resolve
  resolve --> build -->|"nightly.patch"| publish --> pr
  patches --> build
  patches --> publish
  build -.-> report
  publish -.-> report
  pr -->|"preview-build label"| preview --> register --> bridge --> consumer
  pr -->|"test: e2e label"| e2e
  preview -.->|"next run"| report
  e2e -.->|"next run"| report
```

### 1. Resolve the versions

The `resolve` job selects each version that the build moves and writes them to one JSON object. The build, the comparison with the previous nightly, and the report read that object.

**Rolldown.** The build needs the native binding of Rolldown for the same commit. pkg.pr.new builds batches of pushes to `main` and not each commit: of the 12 newest commits on 19 December 2026, 4 had a build. The job therefore asks pkg.pr.new for its newest build of `main` and reads the SHA from the `x-commit-key` response header.

**Vite.** The nightly uses the latest commit of `main`. Vite `main` follows the released Rolldown, though. The changes that Vite needs for an unreleased Rolldown wait on its `rolldown-canary` branch, which maintainers of Vite and Rolldown rebase onto `main`. If that branch changes files in `packages/vite` other than tests, the nightly adds those changes to the Vite commit. The range of changes starts where the branch leaves `main`, so it contains the commits of the branch only.

Rolldown's own CI rebases the whole branch onto Vite `main` and runs the Vite tests of that branch. The nightly takes the source files of `packages/vite` and leaves out the tests, the lockfile, and the other packages, which change often on both branches. The two therefore test different code: a change to a test, the lockfile, or another package on the branch reaches Rolldown's CI only. The run summary shows how many files the branch changes and how many of them the build uses.

From August to mid-December 2026, the branch had such changes on 88 of 137 nights. On 14 December, they covered 18 source files.

The build links Vite to the pinned Rolldown source, so the Rolldown range in Vite's `package.json` has no effect.

**oxc-node and tsdown.** The nightly uses the latest commit of oxc-node `main` and the latest release of tsdown. [Step 2](#2-patch-pin-and-build) gives the reasons.

A scheduled run stops here if nothing changed: `nightly/rolldown` has the same versions on top of the same commit of Vite+ `main`, and the registry bridge serves its complete preview.

A manual run is a `workflow_dispatch` run with one input or more. It can choose each version, for example to bisect a regression or to test a fix:

| Input             | Value                                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `rolldown-commit` | A Rolldown commit that has a pkg.pr.new build                                                                     |
| `vite-commit`     | A Vite commit                                                                                                     |
| `vite-canary`     | A `<base>..<head>` range of `rolldown-canary` commits, or `none`                                                  |
| `from-nightly`    | The commit of an earlier nightly. Its versions, oxc-node and tsdown included, replace the defaults of this table. |

A manual run publishes from a second pull request, `nightly/rolldown-manual`, and does not touch the issue from [step 4](#4-report). `nightly/rolldown` therefore only moves to the latest versions.

A `workflow_dispatch` run without inputs is not a manual run. It does the work of a scheduled run: it moves `nightly/rolldown`, replaces the preview that consumers install, and updates the issue. It also builds when no version changed.

### 2. Patch, pin, and build

**Patches.** Rolldown `main` can need a change in Vite+ that does not build with the released Rolldown, so the change cannot go to the source on `main`. Such a change is a patch file in [`.github/nightly-patches`](../.github/nightly-patches/README.md). The `build` job applies each patch to `main` before it pins the versions.

A pull request that adds a patch runs the `resolve` and `build` jobs with it, so a reviewer sees whether the fix works. The pull request that upgrades `main` to the release applies the patch to the source and deletes the file.

**Pins.** `upgrade-deps.ts --rolldown-commit <sha> --vite-commit <sha> --oxc-node-commit <sha> --tsdown-version <version>` takes each version as an option and changes the versions that must move together:

| Dependency                                                                       | Nightly version                              | Reason                                                                                              |
| -------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Rolldown                                                                         | the resolved commit                          | Subject of the test                                                                                 |
| Vite                                                                             | `main` with the `rolldown-canary` changes    | Subject of the test                                                                                 |
| tsdown, `@tsdown/*`                                                              | latest release                               | Bundles `rolldown-plugin-dts`, which depends on Rolldown's API                                      |
| oxc-node                                                                         | `main`                                       | Compiles against the Oxc version that Rolldown selects; its releases can be weeks behind Rolldown's |
| Oxc crates and `@oxc-project/*`                                                  | Rolldown's versions                          | `sync-remote` already copies them                                                                   |
| TypeScript                                                                       | the range in the root `package.json` of Vite | `sync-remote` already copies it                                                                     |
| Other catalog entries that Rolldown or Vite also declare, such as `fresh-import` | the range of Rolldown or Vite                | `sync-remote` already copies them                                                                   |
| Vitest, Oxlint, Oxfmt, all other                                                 | the pin of `main`                            | Keep a failure attributable to the versions above                                                   |

The script then runs the steps of a normal upgrade: install, `tool sync-remote`, dedupe, and the sync of bundled dependencies. These steps resolve the lockfile again, so a transitive dependency can move too. The nightly pull request lists each of these versions and each catalog range that moved. A run that fails after this step has the same list as `pr-body.md` in its `rolldown-nightly` artifact. `build-upstream` compiles the Linux x64 target with the `ci` profile, and the job runs the unit tests.

No AI step repairs a failed build. The nightly measures whether `main` of Vite+ builds with the next Rolldown and Vite, and a repair would hide the answer. Fixes come from two places: `rolldown-canary` for Vite, and the patch directory for Vite+, where each patch passes a review.

Four parts of the existing pipeline assumed released versions. This RFC changes them:

- **Cargo dependencies.** The vendored Rolldown crates inherit from the root `Cargo.toml`. `sync-remote` copied the Oxc versions only, so a new Rolldown crate or registry dependency broke `cargo` until somebody added it by hand. It now adds each dependency that a Rolldown crate inherits and raises a requirement that is older than Rolldown's. It keeps the features of the root manifest and each requirement with an operator, such as `walkdir = "=2.5.0"`. The daily upgrade uses the same code.
- **Native binding for the build.** The JavaScript build of Vite+ runs Rolldown. `download-rolldown-binaries` fetched the binding from npm by the version in the Rolldown source, and an unreleased commit still has the version of the last release. The action now reads `"preview": true` from `.upstream-versions.json` and downloads the binding of the pinned commit from pkg.pr.new. Only a nightly build sets that field.
- **Upgrade script.** `upgrade-deps.ts` selected new versions for all dependencies at once. It can now update the subset in the table to given versions.
- **Vite source.** The preview build checks out Vite once per platform, so each checkout needs the same changes. The pin in `.upstream-versions.json` records the range of `rolldown-canary` commits, and `merge-vite-canary.ts` applies it after each checkout. A pin without that range leaves Vite as it is.

### 3. Publish through a pull request

The registry bridge accepts packages from `publish-preview-register.yml` on `main` only. That workflow requires an open pull request with the `preview-build` label. The nightly uses this path and adds no second publisher:

1. Apply the patches from `main` and the changes of the `build` job on top of `main`, and update the `nightly/rolldown` pull request.
2. Remove the `preview-build` label and add it again. `publish-preview.yml` starts on the `labeled` event, which GitHub does not send for a label that is already present.
3. `publish-preview.yml` builds all platforms, and `publish-preview-register.yml` publishes them. Together, the two workflows took 33 minutes in the first trial run and 20 minutes in the second.

The bridge receives the packages of a preview in two phases and moves the `pr-<n>` tag of the pull request after the second one. The tag therefore names the last complete nightly.

The branch name is fixed, and its head is the last commit that built and passed the unit tests. A failed night leaves the branch as it was.

**Ecosystem tests.** The workflow sets the `test: e2e` label on the nightly pull request. [`e2e-test.yml`](../.github/workflows/e2e-test.yml) then builds each nightly on Linux and Windows and runs the ecosystem projects. The preview does not wait for these tests. The next run reports their result.

`ci.yml` and `vp-binary-size.yml` skip the two nightly branches by their exact names. The nightly already runs a build and the unit tests, and the full matrix would compete with other pull requests for runners. `ci.yml` fails on each other branch that pins an unreleased commit, `main` included, and `release.yml` stops a release with such a pin. A nightly commit therefore cannot stay on `main` or reach npm unnoticed.

### 4. Report

The `report` job keeps at most one open issue, with the `rolldown-nightly` label:

| Result                                                                                     | Action                                                                                       |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| A job failed                                                                               | Open or comment, with the failed step and each version that moved since the previous nightly |
| A scheduled run finds no complete preview of the previous nightly                          | Open or comment; this run requests a preview again                                           |
| The ecosystem tests or the preview build of the previous nightly failed                    | Open or comment, with a link to each failed job and each version of that nightly             |
| No job failed, and the previous nightly has a complete preview and passing ecosystem tests | Comment and close the issue                                                                  |
| No job failed, but one of the two results of the previous nightly is not known             | Leave the issue as it is                                                                     |

The preview build and the ecosystem tests of a nightly finish after its workflow run ends, so the next run reports them. The third row covers a failed ecosystem project and a failed platform of the preview build, such as Windows. A job that exceeds its time limit counts as failed. The row leaves out the other checks of the pull request, such as the security analysis, because they can fail for a reason that the nightly does not change.

A successful `publish` job shows only that the run requested a preview, so it does not close the issue. The job closes the issue when the registry has the tag of the previous nightly and the newest run of its ecosystem tests passed, also in a run that skips the build because no input changed. In each other case without a failure, the issue stays as it is: the registry bridge does not answer, the tests still run, or the commit has no run of the tests. A failed run stays a problem while a later run for the same commit is in progress. If no previous nightly exists, a published build closes the issue.

A failed nightly means one of two things: one of the inputs has a regression, or Vite+ must adapt to a change in one of them. For the second case, a fix that also works with the current releases goes to the source on `main`. Each other fix goes to the patch directory.

The `report` job assigns each new issue to [hyfdev](https://github.com/hyfdev), who triages it and reports or fixes each regression that comes from Rolldown.

## Consumer contract

A consumer pulls the nightly. This repository does not need to know which suites use it.

1. Find the number of the nightly pull request. It does not change while the pull request stays open:

   ```bash
   pr=$(gh api 'repos/voidzero-dev/vite-plus/pulls?state=open&head=voidzero-dev:nightly/rolldown' --jq '.[0].number')
   ```

2. Read the version behind the `pr-<n>` tag. The tag names a complete build at all times: the bridge moves it after it has each package of a nightly, and a failed night leaves it on the last nightly with a complete preview.

   ```bash
   version=$(npm view "vite-plus@pr-$pr" version --registry https://registry-bridge.viteplus.dev)
   ```

3. Install the build. A project needs both `vite-plus` and the `vite` alias to `@voidzero-dev/vite-plus-core` at this exact version. With `vite-plus` alone, `vp test` and each import of `vite` use the released Vite and Rolldown, so the suite does not test the nightly.

   `vp migrate` sets both. Install the [global `vp` preview](../docs/guide/upgrade.md#global-vp-preview) with `VP_PR_VERSION=$pr`, then [run `vp migrate`](../docs/guide/upgrade-project.md#preview-builds) in the project. Before the tests, check the result in the directory of each package that declares `vite`:

   ```bash
   test "$(node -p "require('./node_modules/vite/package.json').version")" = "$version"
   ```

4. Record the upstream versions next to the test result. The version ends with the commit of the nightly, and `pnpm-workspace.yaml` of that commit has the tsdown version:

   ```bash
   sha=${version#0.0.0-commit.}
   curl -fsS "https://raw.githubusercontent.com/voidzero-dev/vite-plus/$sha/packages/tools/.upstream-versions.json" |
     jq '{ rolldown: .rolldown.hash, vite: .vite.hash, canary: .vite.canary, "oxc-node": ."oxc-node".hash }'
   ```

Do not commit a nightly version to a project. The bridge deletes a commit build after 90 days.

### Find the cause of a failure

Run the same project against three builds:

| Latest Vite+ release | Plain Vite and Rolldown at the nightly commits | Vite+ nightly | Look at                                                  |
| -------------------- | ---------------------------------------------- | ------------- | -------------------------------------------------------- |
| pass                 | fail                                           | fail          | Rolldown or Vite                                         |
| pass                 | pass                                           | fail          | Vite+ `main`, or the integration of Rolldown and Vite    |
| fail                 | any                                            | fail          | The project or the environment; the nightly adds no data |

The second column needs a project that can build without Vite+. Freeze that project at a known commit, so that only the upstream packages change between runs. pkg.pr.new serves both packages for commits on `main`. If the Vite pin has a `canary` range, build Vite from source with those changes.

If the first row applies, start a manual run with `from-nightly` set to the last good nightly and one newer version, such as `rolldown-commit`. If the second row applies, the preview of a recent Vite+ pull request separates the two causes: it contains Vite+ `main` with the released Rolldown and Vite.

## Security

The `build` job runs upstream code that nobody in this repository reviewed. It has a read-only token and no secrets.

A scheduled run belongs to `main`, and a job on `main` can write two caches that later jobs use:

- **GitHub caches in the scope of `main`.** Release builds restore them. Code in a job can save a cache under a key of its choice, so different cache keys do not protect a release build. The `build` job therefore has `cache-mode: read`: GitHub gives it a cache token that can restore a cache and cannot save one. The job restores the Cargo cache that the CI build on `main` saves, and it saves no cache of its own.
- **The cache volume of a Namespace runner profile.** Each job that uses the profile mounts the volume, including CI on `main`, and `cache-mode` does not control it. The `build` job therefore runs on a GitHub-hosted runner. Release and preview builds use runners without a volume.

The preview build and the ecosystem tests of the nightly run upstream code on Namespace runners, like those of each other pull request. The settings of a profile select the branches that can update its volume. They are not part of this repository, and they must allow `main` only.

The `publish` job holds the app token. It uses three inputs and does not install or run anything from them:

- The patches in `.github/nightly-patches`. The job reads them from its own checkout of `main`, where they passed a review.
- The changes of the `build` job. The job accepts changes to eight files that contain pins, lockfiles, and generated bindings, and rejects a change to any other file. Upstream code therefore cannot change a workflow, an action, or a CI script in this repository.
- `pr-body.md` from the `build` job. It becomes the text of the pull request.

The eight files still decide what the preview contains, because a pin or a lockfile can select other code. The check protects this repository and its tokens, not the content of the preview.

`merge-vite-canary.ts` accepts only a range of two full commit SHAs.

The preview packages contain unreleased Rolldown and Vite code, like the builds of both projects on pkg.pr.new. `publish-preview-register.yml` publishes them to the registry bridge and, as for each preview, pushes a Docker image with the `pr-<n>` tag to GHCR. The packages never reach npm, and the image never gets the `latest` tag.

A fork cannot use a branch name to skip CI. The condition in `ci.yml` also checks that the head repository is this one.

## Cost

Each night uses:

- one Linux build with unit tests
- one preview build of 8 platforms, with its registration and its Docker image
- one run of the ecosystem tests on Linux and Windows
- the other workflows that run for each pull request, such as the security analysis

The schedule runs the nightly before the daily upgrade at 00:00 UTC.

A preview saves a native build cache of 20 to 25 MB per platform in the scope of its pull request. Other pull requests free their caches when they close. The nightly pull request stays open, so the `publish` job deletes the caches of the previous preview.

## Limits

- **Changes in Vite+.** An Oxc upgrade in Rolldown can change the AST that Vite+ Rust code uses. A fix that does not compile with the current Rolldown release needs a patch file, and the nightly fails until somebody adds one. Of 27 Rolldown upgrades since June 2026, up to 9 needed a change in Vite+ Rust code or build scripts.
- **tsdown and oxc-node.** Both move with each run, so a failure can come from them. tsdown 0.23.11 changed a TypeScript peer range, and a unit test of Vite+ failed on the day of that release. The report lists each version that moved.
- **TypeScript and catalog ranges.** They follow Vite and Rolldown, so a failure can come from them. TypeScript 7.1 in Vite `main` changed the API that a unit test of Vite+ calls, and the nightly failed before the daily upgrade brought TypeScript 7.1 and the new test code to `main`. The nightly pull request lists each range that moved.
- **oxc-node lag.** The build compiles oxc-node with the Oxc version of Rolldown. If Oxc changed an API that oxc-node uses, the nightly fails until oxc-node adapts. From the end of October to mid-December 2026, oxc-node followed 7 of 8 Oxc upgrades of Rolldown after 7 to 83 hours. It skipped Oxc 0.161 and stayed behind for 7 days.
- **Cargo features.** `sync-remote` does not change the features of a dependency that the root manifest already declares. A crate that needs a new feature fails to compile until a patch file adds the feature.
- **Rust toolchain.** The nightly keeps the toolchain of Vite+. It fails if Rolldown needs a newer one.
- **Vite patches.** `brand-vite` fails when Vite changes a patched line. The daily upgrade has the same limit.
- **Conflicts with `rolldown-canary`.** The nightly fails when the changes on that branch conflict with Vite `main`, until somebody rebases the branch. This applied to 1 of the 88 nights above.
- **Test scope.** The unit tests on Linux x64 gate the preview. The ecosystem tests run on Linux and Windows after the workflow requests the preview, so a consumer can install a nightly that fails them. No job runs the binaries of the other platforms.
- **One run per day.** The nightly tests the last versions of a day. The issue lists the range of each input, and manual runs can bisect it within these limits:
  - pkg.pr.new has a build for about half of the Rolldown commits, so a bisect ends at a range of commits.
  - Each run resolves the lockfile again, so a transitive dependency can differ from an earlier nightly.
  - A new label cancels the preview build in progress, so wait for each preview before the next manual run.
  - The source and the patch files of `main` support the newest versions only. A manual run with an earlier Vite or Rolldown commit can fail on a change that `main` already adapted to, and then it publishes no preview. A Vite commit from before TypeScript 7.1 is an example: the TypeScript range follows Vite, and the unit test of the `exports` map calls the 7.1 API.

## Alternatives

**Inject the Rolldown preview with an npm override.** Vite+ does not resolve `rolldown` from `node_modules`, so the override has no effect.

**Build Vite+ in the CI of each consumer.** Each consumer would maintain the source sync, the Rust toolchain, and the fixes for upstream changes.

**Extend `upgrade-deps.yml`.** That workflow selects releases, updates every dependency, and lets an AI step repair the result. Its pull request is meant to be merged. A second mode would mix two goals in one branch.

**Publish from the nightly workflow.** The registry bridge would have to trust a second workflow that runs unreleased upstream code.

**Open a new pull request each night.** This removes the label toggle and frees the caches, but creates about 365 pull requests per year.

**Use the latest Vite release.** Only Rolldown would change between two runs, which makes a failure easier to attribute. But a released Vite lacks the changes for the next Rolldown, so the nightly would test a pair that no user gets, and can fail until the Vite release.

**Use Vite `main` without `rolldown-canary`.** The nightly could fail for weeks on a problem that Vite already solved on that branch.

**Build the head of `rolldown-canary`.** This needs no merge, but the branch can be three weeks behind `main`. On 23 of the 88 nights, it was based on an older Vite release than the one in Vite+ `main`, so the nightly would report bugs that Vite already fixed.

**Rely on [vite-ecosystem-ci](https://github.com/vitejs/vite-ecosystem-ci).** It tests Vite `main` with Rolldown `main`, but without the Vite+ binding, bundling, and commands.

**Run Vite+ as a suite in the CI of Rolldown or Vite.** This finds a regression before the merge and puts the triage next to the cause. It needs the agreement of those projects, adds a Rust build of about 8 minutes to their CI, and gives no installable build. The options of `upgrade-deps.ts` make this possible later, in addition to the nightly.

**Pin on `main`, and build and test in the pull request.** The workflow on `main` would only update the pins, and the nightly pull request would run the build and the tests in its own cache scope. Upstream code would then never run with the cache scope of `main`, and one build per night would go away. But the branch would also move on a night when the build fails, so only the `pr-<n>` tag would name a good build. This is a possible next step.

**Keep the Vite+ fixes on a branch.** A `nightly/rolldown-fixes` branch has normal commits and diffs. But a fix on that branch fails the regular CI by design, the branch needs its own protection rule and regular rebases, and the upgrade pull request cannot delete it in the same change. Patch files on `main` use the review, the branch protection, and the test run that exist.

**Store the merged Vite changes in the nightly commit.** Each checkout would apply one file instead of fetching two commits. That file would hold upstream code, and the `publish` job would have to accept it in addition to the eight files.

**Gate the preview on the ecosystem tests.** A consumer would then get only a nightly that passes them. But to find the cause of a failed project, somebody must install that same nightly, and the preview is its only installable form. The issue lists each failed project with the versions of that nightly.

**Notify consumers with `repository_dispatch`.** This gives a faster start than polling, but needs a token for each consumer. A consumer that runs once per day gains nothing from it.

## Rollout

1. Merge the workflow. GitHub runs `schedule` only on the default branch, and only a run on `main` publishes and reports. A pull request that changes the workflow runs the `resolve` and `build` jobs, so a reviewer can check the patch before the merge.
2. Start the workflow from `workflow_dispatch` without inputs. This run does the work of a scheduled run, so it moves `nightly/rolldown` and updates the issue. Check the pull request, the preview, the ecosystem tests, and the issue handling.
3. Point the first external suite at the `pr-<n>` tag.
