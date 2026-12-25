# migration_release_age_fixed_date

## `vpt write-file .npmrc 'before=2098-01-01
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

a fixed cutoff never advances, so the advice is not to wait

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

●
■ npm warn using --force Recommended protections disabled.
  npm error code ETARGET
  npm error notarget No matching version found for yuku@<version> with a date before <date>.
  npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
warn: Dependency installation failed (exit code 1). npm found no release of yuku@<version> that it accepts. Check that the version exists, and review `before` and `min-release-age` in your npm config. Then run `vp install` in <workspace>.
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
! Warnings:
  - Dependency installation failed (exit code 1). npm found no release of yuku@<version> that it accepts. Check that the version exists, and review `before` and `min-release-age` in your npm config. Then run `vp install` in <workspace>.
```

## `vpt print-file .npmrc`

the migration adds exemptions for min-release-age only

```
before=2098-01-01
```
