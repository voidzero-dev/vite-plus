# migration_release_age_missing_version

## `vpt write-file .npmrc 'min-release-age=7
min-release-age-exclude[]=yuku
'`


## `vpt json-edit package.json dependencies '{"testnpm2":"99.0.0"}'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

npm reports a version that does not exist in the same way

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

●
■ npm error code ETARGET
  npm error notarget No matching version found for testnpm2@99.0.0 with a date before <date>.
  npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
●
■ npm warn using --force Recommended protections disabled.
  npm error code ETARGET
  npm error notarget No matching version found for testnpm2@99.0.0 with a date before <date>.
  npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
warn: Dependency installation failed (exit code 1). npm found no release of testnpm2@99.0.0 that it accepts. Check that the version exists, and review `before` and `min-release-age` in your npm config. Then run `vp install` in <workspace>.
warn: Dependency installation failed (exit code 1). npm found no release of testnpm2@99.0.0 that it accepts. Check that the version exists, and review `before` and `min-release-age` in your npm config. Then run `vp install` in <workspace>.
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 1 config update applied
! Warnings:
  - Dependency installation failed (exit code 1). npm found no release of testnpm2@99.0.0 that it accepts. Check that the version exists, and review `before` and `min-release-age` in your npm config. Then run `vp install` in <workspace>.
  - Dependency installation failed (exit code 1). npm found no release of testnpm2@99.0.0 that it accepts. Check that the version exists, and review `before` and `min-release-age` in your npm config. Then run `vp install` in <workspace>.
```
