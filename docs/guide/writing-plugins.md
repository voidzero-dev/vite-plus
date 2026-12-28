# Writing Plugins

You can develop a Vite, Vitest, Rolldown, tsdown, or Oxlint plugin in a Vite+ project and publish it for everyone who uses that tool. This page shows how to declare the dependencies so that the plugin also works in projects without Vite+.

## Overview

Your repository uses the tools that Vite+ ships. The files that you publish must refer to the upstream packages instead, because your users may not have `vite-plus`:

- **Source code:** Import from the upstream package, such as `vite`. Do not import from `vite-plus` in files that you publish.
- **`peerDependencies`:** List the upstream package with every version that your plugin supports. This is what your users install against.
- **`devDependencies`:** Install the version that Vite+ uses. Package managers ignore this field when users install your plugin.

| Plugin   | Import from       | Declare for your users              | Install in your repository              |
| -------- | ----------------- | ----------------------------------- | --------------------------------------- |
| Vite     | `vite`            | `vite` in `peerDependencies`        | `vite` as the Vite+ alias               |
| Vitest   | `vitest`          | `vitest` in `peerDependencies`      | `vitest`, and `vite` as the Vite+ alias |
| Rolldown | `rolldown`        | `rolldown` in `peerDependencies`    | `rolldown`                              |
| tsdown   | `tsdown`          | `tsdown` in `peerDependencies`      | `tsdown`                                |
| Oxlint   | `@oxlint/plugins` | `@oxlint/plugins` in `dependencies` | Nothing else                            |

Files that you do not publish, such as `vite.config.ts` and tests, can import from `vite-plus`.

::: warning Declare the upstream package first
`vp pack` keeps packages in `dependencies` and `peerDependencies` external. If `vite` is only in `devDependencies`, `vp pack` copies the types of Vite into your declaration files.

The [`vite-plus/prefer-vite-plus-imports`](./migrate-rules.md#source-rewrite-rules) lint rule, which `vp migrate` enables, also reads these fields. In a package that does not declare `vitest` or `@oxlint/plugins` there, `vp check --fix` changes imports of that package to `vite-plus`.
:::

## Set Up the Package

Create a new package from the library template, which builds with [`vp pack`](./pack.md):

```bash
vp create vite:library --directory vite-plugin-hello
```

For an existing plugin, run [`vp migrate`](./migrate.md). It keeps your peer ranges and the upstream imports of a declared peer.

The examples on this page use pnpm and its catalog. For other package managers, see [Manual Installation](./local-cli.md#manual-installation).

## Vite Plugins

Add `vite` to both fields. The `devDependencies` entry is the alias of Vite+ core that your overrides already use:

```json [package.json]
{
  "name": "vite-plugin-hello",
  "peerDependencies": {
    "vite": "^8.0.0"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

`vp create` and `vp migrate` add the catalog entries and the overrides to `pnpm-workspace.yaml`. The [Vitest section](#vitest-plugins) shows this file.

::: warning Write the peer range out
Do not use `catalog:` for `vite` in `peerDependencies`. The catalog entry is the Vite+ alias, so the published package would ask your users for `@voidzero-dev/vite-plus-core`.
:::

Import from `vite` in the plugin:

```ts [src/index.ts]
import type { Plugin } from 'vite';

export function hello(): Plugin {
  return {
    name: 'vite-plugin-hello',
    transform(code, id) {
      if (id.endsWith('.hello')) {
        return `export default ${JSON.stringify(code)};`;
      }
    },
  };
}
```

Do not import from `vite/rolldown`. Only Vite+ core has this entry point. For Rolldown types, use `import type { Rolldown } from 'vite'`.

In tests, take the Vite API from `vite` and the test API from `vite-plus/test`:

```ts [tests/index.test.ts]
import { build } from 'vite';
import { expect, test } from 'vite-plus/test';

import { hello } from '../src/index.ts';

test('loads .hello files', async () => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [hello()],
    build: {
      write: false,
      rolldownOptions: { input: 'tests/fixture/main.js' },
    },
  });

  expect(JSON.stringify(result)).toContain('Hello from the fixture');
});
```

The fixture must use the imported string, because Vite removes unused values from the output:

```js [tests/fixture/main.js]
import message from './message.hello';

console.log(message);
```

Here, `tests/fixture/message.hello` contains `Hello from the fixture`.

## Vitest Plugins

These steps apply to plugins with a [`configureVitest`](https://vitest.dev/api/advanced/plugin) hook, custom matchers, reporters, and other packages that import `vitest`.

Pin `vitest` to the version that `vp toolchain vitest` shows, in `devDependencies` and in the overrides. Also add the `vite` alias to `devDependencies`. Without it, pnpm before 11.18.0 can install upstream Vite and a second copy of Vitest.

```json [package.json]
{
  "name": "vitest-plugin-hello",
  "peerDependencies": {
    "vitest": "^5.0.0"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  }
}
```

```yaml [pnpm-workspace.yaml]
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<core-version>
  vite-plus: <vite-plus-version>
  vitest: <vitest-version>
overrides:
  vite@*: 'catalog:'
  vitest@*: 'catalog:'
```

Import from `vitest` in the source, and declare your types for `vitest`:

```ts [src/index.ts]
import { expect } from 'vitest';

declare module 'vitest' {
  interface Matchers<R, T> {
    toBeHello: () => R;
  }
}

expect.extend({
  toBeHello(received: unknown) {
    return {
      pass: received === 'hello',
      message: () => `expected ${String(received)} ${this.isNot ? 'not ' : ''}to be "hello"`,
    };
  },
});
```

In this package, also import the test API from `vitest` in your tests. `vp test` still runs them with the Vitest that Vite+ ships. With `vite-plus/test`, your types can be missing if pnpm installs [two copies of Vitest](./migrate-rules.md#declarations-that-tests-still-use).

Users import the package in a [setup file](https://vitest.dev/config/setupfiles), which registers the matcher and its types for all tests:

```ts [vitest.setup.ts]
import 'vitest-plugin-hello';
```

```ts [vitest.config.ts]
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
  },
});
```

## Rolldown Plugins

Vite+ contains Rolldown but does not install the `rolldown` package. Add it with the version that `vp toolchain rolldown` shows, so that your tests use the same Rolldown as `vp build` and `vp pack`:

```json [package.json]
{
  "name": "rolldown-plugin-hello",
  "peerDependencies": {
    "rolldown": "^1.0.0"
  },
  "peerDependenciesMeta": {
    "rolldown": {
      "optional": true
    }
  },
  "devDependencies": {
    "rolldown": "<rolldown-version>",
    "vite-plus": "catalog:"
  }
}
```

```ts [src/index.ts]
import type { Plugin } from 'rolldown';

export function hello(): Plugin {
  return {
    name: 'rolldown-plugin-hello',
    transform: {
      filter: { id: /\.hello$/ },
      handler(code) {
        return { code: `export default ${JSON.stringify(code)};`, moduleType: 'js' };
      },
    },
  };
}
```

Users can add this plugin to `plugins` in Rolldown, Vite, and Vite+, and to [`pack.plugins`](./pack.md#plugins). The optional peer fits a plugin that imports only types from `rolldown`. It saves Vite+ users a second copy of Rolldown. Without `rolldown`, these users get no types for your plugin, and TypeScript reports TS2307 if `skipLibCheck` is off. Remove `peerDependenciesMeta` if your code imports values from `rolldown`.

## tsdown Plugins

tsdown accepts every Rolldown plugin. If your plugin uses only Rolldown hooks, follow [Rolldown Plugins](#rolldown-plugins) instead of this section.

A plugin that reads or changes the tsdown config uses the [tsdown hooks](https://tsdown.dev/advanced/plugins#tsdown-specific-hooks) `tsdownConfig` and `tsdownConfigResolved`, and needs the types of `tsdown`. Vite+ contains tsdown but does not install the `tsdown` package. Add it with the version that `vp toolchain tsdown` shows:

```json [package.json]
{
  "name": "tsdown-plugin-hello",
  "peerDependencies": {
    "tsdown": "^0.23.0"
  },
  "peerDependenciesMeta": {
    "tsdown": {
      "optional": true
    }
  },
  "devDependencies": {
    "tsdown": "<tsdown-version>",
    "vite-plus": "catalog:"
  }
}
```

```ts [src/index.ts]
import type { TsdownPlugin } from 'tsdown';

export function hello(): TsdownPlugin {
  return {
    name: 'tsdown-plugin-hello',
    tsdownConfig() {
      return { define: { __HELLO__: JSON.stringify('Hello from the plugin') } };
    },
  };
}
```

The peer is optional for the same reason as in a Rolldown plugin: Vite+ users do not need a second copy of tsdown. The effect on types is also the same. The range `^0.23.0` covers only the 0.23 releases, so extend it when you support the next minor version.

Users add this plugin to `plugins` in `tsdown.config.ts`, or to [`pack.plugins`](./pack.md#plugins) in Vite+. In the top-level `plugins` array of `vite.config.ts`, `tsdownConfig` does not run, even with `vp pack --from-vite`.

Tests can use the tsdown that Vite+ ships:

```ts [tests/index.test.ts]
import { build } from 'vite-plus/pack';
import { expect, test } from 'vite-plus/test';

import { hello } from '../src/index.ts';

test('defines __HELLO__', async () => {
  const { bundles } = await build({
    config: false,
    entry: 'tests/fixture/index.js',
    logLevel: 'silent',
    write: false,
    clean: false, // Keep the files that `vp pack` wrote to `dist`.
    plugins: [hello()],
  });

  expect(JSON.stringify(bundles[0]?.chunks)).toContain('Hello from the plugin');
});
```

Here, `tests/fixture/index.js` contains `export const message = __HELLO__;`.

## Oxlint Plugins

For rules that you use only in your own repository, see [Writing Your Own Rules](./lint.md#writing-your-own-rules). To publish the rules, import from `@oxlint/plugins` and [add it to `dependencies`](https://oxc.rs/docs/guide/usage/linter/writing-js-plugins.html):

```json [package.json]
{
  "name": "oxlint-plugin-hello",
  "dependencies": {
    "@oxlint/plugins": "^1.43.0"
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  }
}
```

```ts [src/index.ts]
import { definePlugin, defineRule } from '@oxlint/plugins';

const noFoo = defineRule({
  meta: { messages: { noFoo: 'Do not name things "foo".' } },
  create(context) {
    return {
      Identifier(node) {
        if (node.name === 'foo') {
          context.report({ node, messageId: 'noFoo' });
        }
      },
    };
  },
});

export default definePlugin({
  meta: { name: 'hello' },
  rules: { 'no-foo': noFoo },
});
```

Tests can use the Oxlint that Vite+ ships:

```ts [tests/index.test.ts]
import { RuleTester } from 'vite-plus/lint/plugins-dev';
import { describe, it } from 'vite-plus/test';

import plugin from '../src/index.ts';

RuleTester.describe = describe;
RuleTester.it = it;

new RuleTester().run('no-foo', plugin.rules['no-foo']!, {
  valid: ['const bar = 1;'],
  invalid: [{ code: 'const foo = 1;', errors: [{ messageId: 'noFoo' }] }],
});
```

## Test the Published Package

The overrides replace `vite` and `vitest` in every package of your repository, so an example project in the same workspace tests only the Vite+ versions. To test what your users get, build the package and [create the tarball](./package-management/pack.md):

```bash
vp pack
vp pm pack
```

Then install the tarball in an app outside the repository that does not use Vite+:

```bash
npm install -D vite ../vite-plugin-hello/vite-plugin-hello-0.0.0.tgz
```

Add the plugin to the config of the app, and use the value of a `.hello` file. Otherwise, the build can pass even if your plugin is broken:

```ts [vite.config.ts]
import { defineConfig } from 'vite';
import { hello } from 'vite-plugin-hello';

export default defineConfig({
  plugins: [hello()],
});
```

```js [src/main.js]
import message from './message.hello';

document.body.textContent = message;
```

After `npx vite build`, the text of `message.hello` must be in `dist`.

Test the oldest and the newest version in your peer range. If the install brings in `@voidzero-dev/vite-plus-core`, or a file in `dist` imports `vite-plus`, check the peer range and the imports again.
