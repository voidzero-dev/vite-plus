# migration_pending_builds_npm

## `cd gated-build && vp pm pack --pack-destination ../artifacts`


## `cd tsdown && vp pm pack --pack-destination ../artifacts`


## `vpt rm -rf gated-build tsdown`


## `vpt json-edit package.json packageManager npm@12.0.2`


## `vpt json-edit package.json allowScripts.fsevents false`

fsevents installs only on macOS, so deny its script to keep the summary the same on every platform


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

npm 12 blocks the install scripts of gated-build and tsdown in the first install. The summary names only gated-build, because npm no longer has tsdown to approve.

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
• 1 config update applied
! Warnings:
  - npm skipped build scripts for gated-build. Run `vp pm approve-builds gated-build` to approve them.
```
