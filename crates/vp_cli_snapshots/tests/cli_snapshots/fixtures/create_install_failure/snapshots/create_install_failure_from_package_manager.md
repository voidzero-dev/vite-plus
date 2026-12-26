# create_install_failure_from_package_manager

`npm create vite-plus` sets the user agent of npm. The global CLI can be absent, so the retry goes through npm.

## `vp create vite:generator --no-interactive --directory tools/my-generator`

From the workspace root.

**Exit code:** 1

```
●
■ npm error code EUNSUPPORTEDPROTOCOL
  npm error Unsupported URL Type "workspace:": workspace:*
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
◇ Scaffolded tools/my-generator with generator scaffold
• Node <version>  npm <version>
✗ Dependencies were not installed (exit code 1)
→ Next: npm install && npx vp fmt tools/my-generator vite.config.ts
```

## `cd apps/website && vp create vite:generator --no-interactive`

From a package directory: the retry changes to the workspace root first.

**Exit code:** 1

```
● Using default package name: vite-plus-generator
●
■ npm error code EUNSUPPORTEDPROTOCOL
  npm error Unsupported URL Type "workspace:": workspace:*
  npm error A complete log of this run can be found in: <workspace>/.npm-cache/_logs/<timestamp>-debug-0.log

● You may need to run "vp install" manually in <workspace>
◇ Scaffolded tools/vite-plus-generator with generator scaffold
• Node <version>  npm <version>
✗ Dependencies were not installed (exit code 1)
→ Next: cd ../.. && npm install && npx vp fmt tools/vite-plus-generator vite.config.ts
```
