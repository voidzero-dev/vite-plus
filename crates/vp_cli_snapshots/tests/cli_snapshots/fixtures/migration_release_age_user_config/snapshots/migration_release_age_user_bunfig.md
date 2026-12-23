# migration_release_age_user_bunfig

Same as migration_release_age_user_npmrc, for Bun.

## `vpt json-edit package.json packageManager bun@1.4.5`


## `vpt write-file bunfig.toml '[install]
minimumReleaseAge = 604800
'`


## `vpt write-file $VP_HOME/../.bunfig.toml '[install]
minimumReleaseAgeExcludes = ["@acme/widget"]
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  bun <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
! Warnings:
  - bun reads `minimumReleaseAgeExcludes` from this project's bunfig.toml and ignores the list in your user config. Add the packages that this project needs from your list to bunfig.toml.
```

## `vpt grep-file bunfig.toml @acme`

the project's list does not name the user's package

**Exit code:** 1

```
bunfig.toml: missing "@acme"
pattern not found
```

## `vpt stat-file node_modules/@acme/widget/package.json --assert file`

```
node_modules/@acme/widget/package.json: file
```
