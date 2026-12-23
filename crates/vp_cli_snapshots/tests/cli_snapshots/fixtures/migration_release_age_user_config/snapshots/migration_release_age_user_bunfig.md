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

◇ Updated . to Vite+ <version>
• Node <version>  bun <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
• Package manager settings configured
! Warnings:
  - bunfig.toml is unchanged, because Bun reads one `minimumReleaseAgeExcludes` list only and you have one outside this project. If the install rejects a Vite+ package as too new, add the package to your list.
```

## `vpt print-file bunfig.toml`

```
[install]
minimumReleaseAge = 604800
```
