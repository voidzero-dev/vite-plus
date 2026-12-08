# create_install_failure

The root package depends on a workspace package that does not exist, so the install fails. `vp create` reports the failure, gives the commands that finish the setup, and exits with code 1.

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
→ Next: cd packages/vite-plus-library && vp install && vp fmt
```

## `vpt print-file packages/vite-plus-library/vite.config.ts`

The format step did not run: the config keeps the layout that the scaffold wrote.

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: { deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true },
    dts: {
      generator: 'tsgo',
    },
    exports: true,
  },

});
```
