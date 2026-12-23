# migration_release_age_user_npmrc

A project that already uses Vite+ and has no lockfile. The user's own list lets a new @acme/widget through. The install keeps it, and the project's .npmrc does not name it.

## `vpt json-edit package.json packageManager npm@11.17.0`


## `vpt write-file .npmrc 'min-release-age=7
'`


## `vpt write-file $VP_HOME/../.npmrc 'min-release-age-exclude[]=@acme/*
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
! Warnings:
  - npm reads `min-release-age-exclude` from this project's .npmrc and ignores the list in your user config. Add the packages that this project needs from your list to .npmrc.
```

## `vpt print-file .npmrc`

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

## `vpt stat-file node_modules/@acme/widget/package.json --assert file`

```
node_modules/@acme/widget/package.json: file
```
