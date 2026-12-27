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
  - bunfig.toml is unchanged, because Bun reads only one `minimumReleaseAgeExcludes` list, and one here would hide your own. If the install rejects packages as too new, add them to your own list.
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file bunfig.toml`

```
[install]
minimumReleaseAge = 604800
```
