# create_next_command_library

## `vp create vite:library --no-interactive`

verify next command suggests vp run

```
● Using default package name: vite-plus-library
◇ Scaffolded vite-plus-library with TypeScript library
• Node <version>  pnpm <version>
→ Next: cd vite-plus-library && vp run
```

## `vpt print-file vite-plus-library/pnpm-workspace.yaml`

standalone library workspace settings on modern pnpm

```
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: "catalog:"
```

## `vpt print-file vite-plus-library/vite.config.ts`

The standalone library enables declarations and lets vp pack select the generator.

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  pack: {
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    dts: true,
    exports: true,
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
});
```
