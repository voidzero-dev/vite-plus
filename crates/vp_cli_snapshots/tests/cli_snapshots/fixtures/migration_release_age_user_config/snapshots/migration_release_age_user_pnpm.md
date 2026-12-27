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
  - Migration did not add the Vite+ packages to `minimumReleaseAgeExclude`, because that could hide or break a list you already have. To let new Vite+ versions through, make sure your list has these packages: vite-plus, @voidzero-dev/*, oxlint, @oxlint/*, tsrs, @tsrs/*, oxfmt, @oxfmt/*, @oxc-project/*, vitest, @vitest/*
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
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
