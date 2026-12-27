# migration_release_age_user_npmrc

npm reads one list only, so a list in the project would hide the user's. The project's .npmrc stays as it is.

## `vpt json-edit package.json packageManager npm@11.17.0`


## `vpt write-file .npmrc 'min-release-age=7
'`


## `vpt write-file $VP_HOME/../.npmrc 'min-release-age-exclude[]=@acme/*
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
• Package manager settings configured
! Warnings:
  - .npmrc is unchanged, because npm reads only one `min-release-age-exclude` list, and one here would hide your own. To let new Vite+ versions through, add these packages to your own list: vite-plus, @voidzero-dev/*, oxlint, @oxlint/*, tsrs, @tsrs/*, oxfmt, @oxfmt/*, @oxc-project/*, vitest, @vitest/*
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file .npmrc`

```
min-release-age=7
```
