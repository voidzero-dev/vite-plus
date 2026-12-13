# Dev

`vp dev` starts the Vite development server.

## Overview

`vp dev` runs the standard Vite development server through Vite+, so you keep the normal Vite dev experience while using the same CLI entry point as the rest of the toolchain. For more information about using and configuring the dev server, see the [Vite guide](https://vite.dev/guide/).

::: info
`vp dev` always starts Vite. Use [`vp run dev`](/guide/run#built-in-commands-vs-scripts) to run the package's `dev` script or task.

Astro, Nuxt, and VitePress have their own dev servers. If the selected package has no `dev` script or task, `vp dev` can suggest a framework command such as `vp exec astro dev`. The suggestion does not change which server starts.
:::

## Usage

```bash
vp dev
```

## Configuration

Use standard Vite config in `vite.config.ts`. For the full configuration reference, see the [Vite config docs](https://vite.dev/config/).

Use it for:

- [plugins](https://vite.dev/guide/using-plugins)
- [aliases](https://vite.dev/config/shared-options#resolve-alias)
- [`server`](https://vite.dev/config/server-options)
- [environment modes](https://vite.dev/guide/env-and-mode)
