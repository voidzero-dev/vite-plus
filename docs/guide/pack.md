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

### Plugins

Put library bundling plugins in `pack.plugins`. `vp pack` does not automatically reuse the top-level `plugins` array used by `vp dev` and `vp build`.

If the plugin factory should only run when packaging the library, use a getter. This example uses `replacePlugin` from a `rolldown` dev dependency:

```ts [vite.config.ts]
import { replacePlugin } from 'rolldown/plugins';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  pack: {
    get plugins() {
      return [replacePlugin({ 'process.env.BUILD_CHANNEL': '"stable"' })];
    },
  },
});
```

The getter defers the call to `replacePlugin`, not the module import. Do not wrap `pack.plugins` in `lazyPlugins`: that helper skips its callback when Vite+ reads the `pack` block, so the library builds without the plugin.

## Declaration Files

With `dts` enabled, tsdown selects the declaration generator. It uses the project's `typescript`, or Oxc when the tsconfig enables `isolatedDeclarations`.

If `typescript` is not installed, `vp pack` generates declarations with the `tsrs` compiler that Vite+ ships for type-aware linting. This support is experimental. tsrs reads compiler options only from the tsconfig file, so `dts.compilerOptions` and `dts.tsconfigRaw` require `typescript`.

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
