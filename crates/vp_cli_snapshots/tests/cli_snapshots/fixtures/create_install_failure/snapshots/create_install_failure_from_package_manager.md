# create_install_failure_from_package_manager

`pnpm create vite-plus` sets the user agent of pnpm. The global CLI can be absent, so the recovery commands go through pnpm.

## `vp create vite:library --no-interactive`

**Exit code:** 1

```
● Using default package name: vite-plus-library
● Scope: all 2 workspace projects
   ERR_PNPM_WORKSPACE_PKG_NOT_FOUND  In : "missing-package@workspace:*" is in the dependencies but no package named "missing-package" is present in the workspace

  This error happened while installing a direct dependency of <workspace>

  Packages found in the workspace:

■
● You may need to run "vp install" manually in <workspace>
◇ Scaffolded packages/vite-plus-library with TypeScript library
• Node <version>  pnpm <version>
✗ Dependencies were not installed
→ Next: cd packages/vite-plus-library && pnpm install && pnpm exec vp fmt
```
