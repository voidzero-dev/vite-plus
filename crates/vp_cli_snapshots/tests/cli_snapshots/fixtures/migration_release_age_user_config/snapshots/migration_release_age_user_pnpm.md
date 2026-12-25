# migration_release_age_user_pnpm

Same as migration_release_age_user_npmrc, for pnpm 10.

## `vpt json-edit package.json packageManager pnpm@10.33.2`


## `vpt write-file pnpm-workspace.yaml 'minimumReleaseAge: 10080
'`


## `vpt write-file $VP_HOME/../.npmrc 'minimum-release-age-exclude[]=@acme/*
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
• Package manager settings configured
! Warnings:
  - Migration did not add `minimumReleaseAgeExclude` to pnpm-workspace.yaml, because pnpm reads only one list, and one here could hide yours. To let new Vite+ versions through, make sure your own list has these packages: vite-plus, @voidzero-dev/*, oxlint, @oxlint/*, tsrs, @tsrs/*, oxfmt, @oxfmt/*, @oxc-project/*, vitest, @vitest/*
```

## `vpt print-file pnpm-workspace.yaml`

```
minimumReleaseAge: 10080
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
```
