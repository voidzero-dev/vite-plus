# Pack Config

`vp pack` reads tsdown settings from the `pack` block in `vite.config.ts`. See [tsdown's configuration](https://tsdown.dev/options/config-file) for details.

## Example

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    dts: true,
    format: ['esm', 'cjs'],
    sourcemap: true,
  },
});
```

## Workspace

Set `workspace` to build every package of a monorepo with one command. A glob matches package directories; `true` auto-detects nested `package.json` files. `node_modules`, `dist`, `test`/`tests`, and `temp`/`tmp` directories are always excluded.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    workspace: ['packages/*'],
  },
});
```

Every matched package builds with the root `pack` block applied to the package directory: the entry defaults to that package's `src/index.ts`, and the config name defaults from its `package.json`. Packages without an entry are skipped, so the workspace root does not need one. Use `vp pack --filter <name>` to build a single package.

All settings come from the root `pack` block; `vp pack` does not read per-package `vite.config.ts` files in workspace mode.
