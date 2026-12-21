# Nightly patches

The [Rolldown Nightly](../workflows/rolldown-nightly.yml) workflow applies each `*.patch` file in this directory to `main`, in name order, before it pins the upstream commits. A patch holds a change that Vite+ needs for unreleased Rolldown or Vite code and that does not build with the released versions.

A change that also works with the released versions belongs in the source on `main`, not here.

## Add a patch

1. Reproduce the failure. The workflow applies the patch files of this directory before it records `nightly.patch`, so that file does not contain them. Apply both, in the same order:
   1. Check out the commit of `main` that the failed run used.
   2. Apply each patch file of this directory, in name order, with `git apply --3way`.
   3. Download the `rolldown-nightly` artifact of the run and apply its `nightly.patch` with `git apply --index`.
   4. Run `pnpm tool sync-remote`, which checks out the pinned upstream commits, and build as [CONTRIBUTING.md](../../CONTRIBUTING.md) describes.
2. Fix the Vite+ source.
3. Write the fix to a patch file. Name the files of the fix, so that the patch leaves out the pins and lockfiles from `nightly.patch`:

   ```sh
   git diff -- <files of the fix> > .github/nightly-patches/0001-<topic>.patch
   ```

4. Open a pull request with the patch file. The workflow builds and tests the pull request with all patches, so its `Build and test` job shows whether the fix works.

The workflow applies each patch to each run. A manual run that selects versions from before the upstream change can therefore fail.

## Remove a patch

Delete the file in the pull request that brings the change to `main`. That is the upgrade to the Rolldown or Vite release in most cases: apply the patch there with `git apply`, then delete it.

The nightly fails when a patch no longer applies. Update the patch, or delete it if `main` has the change.
