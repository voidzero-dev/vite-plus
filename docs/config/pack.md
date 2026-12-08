# Pack Config

`vp pack` reads tsdown settings from the `pack` block in `vite.config.ts`. See [tsdown's configuration](https://tsdown.dev/options/config-file) for details.

Declare `pack` in the exported config or return it from a config function. If a top-level Vite plugin supplies or changes `pack` in a `config` hook, move those settings into the exported block. The loader skips Vite config hooks.

Use `pack.plugins` for plugins that transform the bundle. Set `--from-vite` to reuse Vite plugins and aliases through tsdown. In watch mode, `vp pack` reloads the config when you edit it or a local file it imports.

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
