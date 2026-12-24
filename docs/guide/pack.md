# Pack

`vp pack` builds libraries for production with [tsdown](https://tsdown.dev/guide/).

## Overview

`vp pack` builds libraries and standalone executables with tsdown. Use it for publishable packages and binary outputs. If you want to build a web application, use `vp build`. `vp pack` covers everything you need for building libraries out of the box, including declaration file generation, multiple output formats, source maps, and minification.

For more information about how tsdown works, see the official [tsdown guide](https://tsdown.dev/guide/).

## Usage

```bash
vp pack
vp pack src/index.ts --dts
vp pack --watch
```

## Configuration

Put packaging configuration directly in the `pack` block in `vite.config.ts` so all your configuration stays in one place. We do not recommend using `tsdown.config.ts` with Vite+.

See the [tsdown guide](https://tsdown.dev/guide/) and the [tsdown config file docs](https://tsdown.dev/options/config-file) to learn more about how to use and configure `vp pack`.

Use it for:

- [declaration files (`dts`)](https://tsdown.dev/options/dts)
- [output formats](https://tsdown.dev/options/output-format)
- [watch mode](https://tsdown.dev/options/watch-mode)
- [standalone executables](https://tsdown.dev/options/exe#executable)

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

### Output Extensions, Dependencies, and Banners

- **`fixedExtension`:** Defaults to `true` on Node, emitting `.mjs`/`.d.mts` and `.cjs`/`.d.cts`. Set `fixedExtension: false` in `"type": "module"` packages to keep `.js`/`.d.ts` for ESM alongside `.cjs`/`.d.cts` for CJS.
- **`deps.alwaysBundle` / `deps.neverBundle`:** Force specific packages into the bundle with `deps.alwaysBundle` (replaces `noExternal`), or keep packages external with `deps.neverBundle` (replaces `external`; set `true` to externalize all dependencies).
- **`deps.onlyBundle`:** Allowlist of `node_modules` packages permitted in the bundle. Set `deps.onlyBundle: false` to silence bundling hints cleanly when bundling a runtime dependency with `deps.alwaysBundle` and `dts: true` (avoids unused-entry notices on the declaration pass).
- **`banner`:** Prepends text (such as a license header or shebang) to emitted chunks. Accepts a string, `{ js?, css?, dts? }`, or a function `({ format, fileName }) => ...`.

See [Pack Config](/config/pack#key-options) for a full example.

### Plugins

Add [tsdown plugins](https://tsdown.dev/advanced/plugins#how-to-use-plugins) to `pack.plugins` in `vite.config.ts`. To also use the top-level `plugins` array that `vp dev` and `vp build` use, run `vp pack --from-vite`.

```ts [vite.config.ts]
import SomePlugin from 'some-plugin';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    plugins: [SomePlugin()],
  },
});
```

To defer plugin setup, use [`lazyPlugins`](./troubleshooting.md#slow-config-loading-caused-by-heavy-plugins) in `pack.plugins`. For example, `plugins: lazyPlugins(() => [SomePlugin()])` creates the plugin when tsdown loads the pack plugins. This works with or without `--from-vite`.

::: details When to use a getter
With the array above, `SomePlugin()` runs whenever a command loads `vite.config.ts`. If it does expensive work during setup, such as scanning files, use a getter to defer that work until something reads `pack.plugins`. This lets commands like `vp lint` load the config without creating the plugin.

```ts [vite.config.ts]
import SomePlugin from 'some-plugin';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    get plugins() {
      return [SomePlugin()];
    },
  },
});
```

The static import still loads with the config. Each read of `pack.plugins` calls `SomePlugin()` again. If you use `mergeConfig` to combine two `pack` blocks, the merge can trigger setup early.
:::

### Upgrading from tsdown 0.23

Run `vp migrate` to update [deprecated pack options](./migrate-rules.md#pack-configuration). Until you update them, `vp pack` and `build()` from `vite-plus/pack` still honor `external`, `noExternal`, `cjsDefault`, and the old declaration options. They warn when you use these options. If you use `--fail-on-warn`, migrate before you build.

## Declaration Files

With `dts` enabled, tsdown selects the declaration generator. It uses the project's `typescript`, or Oxc when the tsconfig enables `isolatedDeclarations`.

If `typescript` is missing or the installed version is 7.0, `vp pack` can use the bundled `tsrs` compiler automatically. This experimental fallback requires a tsconfig file. Move `dts.compilerOptions` and `dts.tsconfigRaw` into that file or use TypeScript 5 or 6. If you explicitly select `generator: 'tsgo'`, install TypeScript 7.1 or later or remove the setting to let `vp pack` select the generator.

To use tsrs also when the project installs `typescript`, set the generator. `vp pack` then uses the `tsrs` that Vite+ ships and prints the same experimental notice. To use another `tsrs` installation, set `dts.tsrs.moduleUrl`. The experimental warning of the declaration plugin then stays.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    dts: { generator: 'tsrs' },
  },
});
```

## Standalone Executables

`vp pack` can also build standalone executables through tsdown's experimental [`exe` option](https://tsdown.dev/options/exe#executable).

Use this when you want to ship a CLI or other Node-based tool as a native executable that runs without requiring Node.js to be installed separately.

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    entry: ['src/cli.ts'],
    exe: true,
  },
});
```

Executable support is bundled into Vite+, so you do not need to install `@tsdown/exe` separately.

Building executables uses Node's [Single Executable Applications](https://nodejs.org/api/single-executable-applications.html) support and requires Node.js 25.7.0 or later. Switch the active runtime with `vp env use 26` if `vp pack --exe` reports an unsupported version.

See the official [tsdown executable docs](https://tsdown.dev/options/exe#executable) for details about configuring custom file names, embedded assets, and cross-platform targets.

## CSS Bundling

`vp pack` can transform and bundle CSS (including CSS Modules and [Lightning CSS](https://lightningcss.dev/) optimizations) for your entry points. This support is bundled into Vite+, so you do not need to install `@tsdown/css` or `lightningcss` separately, it works out of the box.

## Asset Imports

`vp pack` does not handle Vite's asset import queries such as `?raw` and `?url`, so an import like `./icon.svg?raw` fails to build. CSS `?inline` imports work through the bundled CSS support.

To import a file as a string, add [`unplugin-raw`](https://github.com/unplugin/unplugin-raw) to [`pack.plugins`](#plugins):

```ts [vite.config.ts]
import Raw from 'unplugin-raw/rolldown';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    plugins: [Raw()],
  },
});
```
