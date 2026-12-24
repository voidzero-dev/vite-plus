# migration_release_age_blocked

Vite+ pins an exact version of `@oxc-project/types`, which the migration does not exempt from a release-age policy. `mock-publish-times.json` makes every version of it too new.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

names the blocked package and says when to install again

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

●
■ npm warn using --force Recommended protections disabled.
  npm error code ETARGET
  npm error notarget No matching version found for @oxc-project/types@=<version> with a date before <date>.
  npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
warn: Dependency installation failed (exit code 1). Your release-age policy accepts no release of @oxc-project/types@<version>. If the release is new, wait until the policy accepts it, or exempt the package. Then run `vp install` in <workspace>.
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
! Warnings:
  - Dependency installation failed (exit code 1). Your release-age policy accepts no release of @oxc-project/types@<version>. If the release is new, wait until the policy accepts it, or exempt the package. Then run `vp install` in <workspace>.
```

## `vpt print-file .npmrc`

keeps the policy and exempts the packages of the toolchain

```
min-release-age=7
min-release-age-exclude[]=vite-plus
min-release-age-exclude[]=@voidzero-dev/*
min-release-age-exclude[]=oxlint
min-release-age-exclude[]=@oxlint/*
min-release-age-exclude[]=tsrs
min-release-age-exclude[]=@tsrs/*
min-release-age-exclude[]=oxfmt
min-release-age-exclude[]=@oxfmt/*
min-release-age-exclude[]=vitest
min-release-age-exclude[]=@vitest/*
```
