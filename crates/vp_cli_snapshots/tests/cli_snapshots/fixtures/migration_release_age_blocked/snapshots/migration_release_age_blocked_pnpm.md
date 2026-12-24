# migration_release_age_blocked_pnpm

## `vpt json-edit package.json packageManager pnpm@11.24.0`


## `vpt write-file pnpm-workspace.yaml 'minimumReleaseAge: 10080
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the cutoff of pnpm moves with the time by default, so the advice is to wait

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

● Progress: resolved 1, reused 0, downloaded 0, added 0
  [ERR_PNPM_NO_MATURE_MATCHING_VERSION] 1 version does not meet the minimumReleaseAge constraint:
    yuku@<version> was published at 2099-01-01T00:00:00.000Z, within the minimumReleaseAge cutoff (<date>)

■
● You may need to run "vp install" manually in <workspace>
warn: Dependency installation failed (exit code 1). Your release-age policy blocks yuku@<version>. Exempt it, or wait until the policy accepts it (waiting does not help if your pnpm settings have `resolutionMode: time-based` or `referenceTime`). Then run `vp install` in <workspace>.
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied
! Warnings:
  - Dependency installation failed (exit code 1). Your release-age policy blocks yuku@<version>. Exempt it, or wait until the policy accepts it (waiting does not help if your pnpm settings have `resolutionMode: time-based` or `referenceTime`). Then run `vp install` in <workspace>.
```
