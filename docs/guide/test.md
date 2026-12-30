# Test

`vp test` runs tests with [Vitest](https://vitest.dev).

Vite+ depends on Vitest `5.1.2`, which requires Node `^22.18.0 || ^24.11.0 || >=26.0.0`. For existing projects, follow [Upgrade to Vitest 5](./vitest-v5.md) before updating dependencies.

`vp test` resolves Vitest from `vite-plus`'s dependencies first, then from your project.

## Overview

`vp test` is built on [Vitest](https://vitest.dev/), so you get a Vite-native test runner that reuses your Vite config and plugins, supports Jest-style expectations, snapshots, and coverage, and handles modern ESM, TypeScript, and JSX projects cleanly.

Import test APIs from `vite-plus/test` instead of `vitest`, so a single `vite-plus` install is enough and you do not need to install `vitest` directly:

```ts [src/example.test.ts]
import { describe, expect, it, vi } from 'vite-plus/test';
```

`vp test` still resolves bundled `vitest` at runtime (and flat installers like `npm` may hoist it), so leftover `'vitest'` imports can pass tests silently while breaking under TypeScript or strict package managers like pnpm — always rewrite test imports to `'vite-plus/test'` when removing `vitest`.

For the browser mode subpaths (`vite-plus/test/browser*`), see [Migrating Vitest](/guide/migrate#vitest).

::: info
`vp test` always runs the built-in Vitest command. If your project also has a `test` script in `package.json`, run `vp run test` when you want to run that script instead. See [Built-in Commands vs Scripts](/guide/run#built-in-commands-vs-scripts).
:::

## Usage

```bash
vp test
vp test watch
vp test run --coverage
```

::: info
Unlike Vitest on its own, `vp test` does not stay in watch mode by default. Use `vp test` when you want a normal test run, and use `vp test watch` when you want to jump into watch mode.
:::

## Configuration

Put test configuration directly in the `test` block in `vite.config.ts` so all your configuration stays in one place. We do not recommend using `vitest.config.ts` with Vite+.

::: warning
`vitest.config.*` takes precedence over `vite.config.ts`
Vitest searches `vitest.config.*` before `vite.config.*` and ignores the `test` block in `vite.config.ts` whenever a `vitest.config.ts`, `vitest.config.mts`, or `vitest.config.js` file exists. `vp migrate` does not merge or remove `vitest.config.ts`. When you consolidate into `vite.config.ts`, delete `vitest.config.*` too.
:::

### Matcher augmentations and globals types

- Declare custom matchers for `expect.extend` on `Matchers<R, T>` or `Assertion<R, T>`, inside `declare module 'vite-plus/test'` in a file with `import 'vite-plus/test'`. Use `declare module 'vitest'` only for [tests that still use the `vitest` types](./migrate-rules.md#declarations-that-tests-still-use), with a direct `vitest` dependency pinned to Vite+'s exact bundled version, and for [matchers that you publish](./writing-plugins.md#vitest-plugins).
- To register jest-dom matchers at runtime, add `import '@testing-library/jest-dom/vitest'` to a file listed in `test.setupFiles` or to each test file that uses the matchers. The root entry targets Jest. For type checking, include the TypeScript setup file in `tsconfig.json` or add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. The `types` entry loads declarations only. Upgrading to `@testing-library/jest-dom` 8 aligns its `vitest` peer with Vitest 5.
- If tests use global `test`, `expect`, or `vi` with `test.globals: true`, add `"vite-plus/test/globals"` to `tsconfig.json` `compilerOptions.types` instead of `"vitest/globals"`.

Migrating from Jest? See [Migrate from Jest to `vp test`](./migrate-jest.md).

```ts [vite.config.ts]
import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
});
```

For the full Vitest configuration reference, see the [Vitest config docs](https://vitest.dev/config/).

## Compile cache

On Linux, the test workers use the [Node.js compile cache](https://nodejs.org/api/module.html#module-compile-cache), so they do not compile Vitest, the test environment, and your dependencies again for each test file. This needs a config that uses `defineConfig` or `defineProject` from `vite-plus`. It covers the `forks` pool, which is the default. With `vmForks`, it does not cover the dependencies that your tests import, and the `threads` and `vmThreads` pools use it only if you set `NODE_COMPILE_CACHE`.

The cache is in `node-compile-cache` in the system's temporary directory, or in the directory that `NODE_COMPILE_CACHE` names. On CI, keep this directory between runs to save more time. To turn the cache off, set `NODE_DISABLE_COMPILE_CACHE=1`. Tests that measure V8 coverage themselves with `node:inspector` need this, because V8 cannot report precise coverage for cached code.

A [cached task](/config/run#cache) does not get these variables or `TMPDIR` by default. Add the ones that you use to [`untrackedEnv`](/config/run#cache-untrackedenv).

## Browser mode

`vp install` does not download the browsers that Vitest [browser mode](https://vitest.dev/guide/browser/) uses with Playwright. To download them after each install, add `playwright install` to the `prepare` script. For example, for headless Chromium:

```json [package.json]
{
  "scripts": {
    "prepare": "vp config && playwright install --only-shell chromium"
  }
}
```

This runs the project's own Playwright, so it installs the browser revision your tests expect. If the download fails, `vp install` fails too.

Yarn 2+ does not run `prepare` on install. In private Yarn 2+ projects, use `postinstall` instead.

For other browsers and options, see the [Playwright browsers docs](https://playwright.dev/docs/browsers). For CI and containers, see [Browser mode tests](/guide/docker#browser-mode-tests-vitest-playwright).
