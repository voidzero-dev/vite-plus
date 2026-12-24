# Migrate from Jest to `vp test`

`vp migrate` does not convert Jest configuration, Jest APIs in tests, or Jest packages. It prints a warning and leaves Jest files in place so your tests keep running until you migrate them. Use this guide to move tests from Jest (`jest`, `ts-jest` or `babel-jest`, `jest-environment-*`) to Vite+'s bundled Vitest runner (`vp test`).

Vite+ bundles Vitest 5. Import test APIs from `vite-plus/test` so a single `vite-plus` installation provides both runtime and types.

## Target result

- `package.json` has `vite-plus` (and `typescript` when you type-check), and no longer has `jest`, `ts-jest` or `babel-jest`, `@types/jest`, `jest-environment-*`, or `@jest/globals`.
- `jest.config.*` and any `package.json` `jest` key are removed after their settings move into `test` in `vite.config.ts`.
- `scripts.test` runs `vp test` or `vp test run` (for example `"test": "vp test run"`), not `jest`.
- Test files import `describe`, `it` or `test`, `expect`, `vi`, `beforeEach`, and hooks from `vite-plus/test`. No file references `jest.*` or imports `@jest/globals`.

## Convert `jest.config.*` to `test` in `vite.config.ts`

Delete `vitest.config.*` if you consolidate into `vite.config.ts`: Vitest resolves `vitest.config.*` before `vite.config.*` and silently ignores `test` settings in `vite.config.ts` while `vitest.config.*` exists.

| Jest option                                                                        | Vitest (`test` in `vite.config.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `testEnvironment: 'jsdom'`                                                         | `test.environment: 'jsdom'` (`jsdom` must be in `devDependencies`)                                                                                                                                                                                                                                                                                                                                                                                                        |
| `testEnvironment: 'node'`                                                          | `test.environment: 'node'` (the default)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `setupFiles` + `setupFilesAfterEnv`                                                | Both go into one `test.setupFiles` array, in order (`setupFiles` entries first, then `setupFilesAfterEnv` entries). Vitest has no separate `setupFilesAfterEnv` key; all `setupFiles` run after the test framework is installed. Convert `.cjs` setup scripts to ESM or keep them `.cjs`/`.mjs` — Vitest loads CommonJS setup files, and in them `expect` or globals are available only when `test.globals: true` (import `expect` in a `.ts`/`.mts` setup file instead). |
| `transform` (`ts-jest` / `babel-jest`)                                             | Remove. Vite+ compiles TypeScript and JSX natively without `ts-jest` or Babel. If `ts-jest` overrode `tsconfig` options such as `module: 'commonjs'`, align `tsconfig.json` to ESM (`module: 'ESNext'`, `moduleResolution: 'bundler'`) and remove those overrides.                                                                                                                                                                                                        |
| `moduleNameMapper` path alias (`'^@/(.*)$': '<rootDir>/src/$1'`)                   | `resolve.alias` (applies to both app and tests) or `test.alias`: `{ '@': fileURLToPath(new URL('./src', import.meta.url)) }`. Prefer exact-prefix string keys for directory aliases.                                                                                                                                                                                                                                                                                      |
| `moduleNameMapper` file extension regex (`'\\.svg$': '<rootDir>/test/svgMock.ts'`) | `test.alias: [{ find: /^.*\.svg$/, replacement: fileURLToPath(new URL('./test/svgMock.ts', import.meta.url)) }]`. **Anchor the regex with `^` and `.*`**: Vite string-replaces the matched substring, so `/\.svg$/` turns `./logo.svg` into `./test/svgMock.ts.svg` instead of replacing the whole path. Keep path mappings in `test.alias` rather than `resolve.alias` when only tests should see mocks, so `vp build` still bundles real `.svg` assets.                 |
| `clearMocks` / `restoreMocks`                                                      | Keep both names under `test`. Jest defaults `clearMocks` to `false` and Vitest 5 defaults it to `true`. Set `clearMocks: false` if tests rely on earlier call history.                                                                                                                                                                                                                                                                                                    |
| `resetMocks`                                                                       | Set `test.mockReset` to the same value. For example, use `mockReset: true` to reset mock implementations before each test.                                                                                                                                                                                                                                                                                                                                                |
| `testMatch` / `testRegex` / `roots`                                                | `test.include` / `test.exclude` globs relative to the project root. Do not narrow `include` or widen `exclude` to hide old Jest test files — convert every test file.                                                                                                                                                                                                                                                                                                     |
| `globals: true` (Jest defaults globals on)                                         | Import test APIs from `vite-plus/test` in each test file (recommended). If you enable `test.globals: true` for global `describe`/`it`/`expect`, note that `vi` is also global at runtime and its type comes from `'vite-plus/test/globals'` in `tsconfig.json` `compilerOptions.types` — remove `'jest'` from `types`.                                                                                                                                                    |

## Rewrite `jest.*` calls in test files

`import` from `vite-plus/test` and replace `jest` with `vi`:

| Jest                                                                       | Vite+ (`vite-plus/test`)                                                        |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `jest.fn()`                                                                | `vi.fn()`                                                                       |
| `jest.spyOn(obj, 'method')`                                                | `vi.spyOn(obj, 'method')`                                                       |
| `jest.mock('./mod', factory)` / `jest.unmock` / `jest.doMock`              | `vi.mock` / `vi.unmock` / `vi.doMock` (see hoisting note below)                 |
| `jest.isMockFunction(fn)`                                                  | `vi.isMockFunction(fn)`                                                         |
| `jest.useFakeTimers()` / `jest.useRealTimers()`                            | `vi.useFakeTimers()` / `vi.useRealTimers()`                                     |
| `jest.advanceTimersByTime(ms)` / `jest.runAllTimers()`                     | `vi.advanceTimersByTime(ms)` / `vi.runAllTimers()`                              |
| `jest.clearAllMocks()` / `jest.resetAllMocks()` / `jest.restoreAllMocks()` | `vi.clearAllMocks()` / `vi.resetAllMocks()` / `vi.restoreAllMocks()`            |
| `jest.requireActual('./mod')`                                              | `vi.importActual('./mod')` (async — `await` it inside an async factory)         |
| `import { ... } from '@jest/globals'`                                      | Import from `vite-plus/test`                                                    |
| `toBeCalledWith` / `toBeCalledTimes`                                       | Supported as aliases; prefer `toHaveBeenCalledWith` / `toHaveBeenCalledTimes`   |
| `jest.setTimeout(ms)`                                                      | Pass timeout as third argument to `test`/`describe`, or `testTimeout` in config |

**Mock hoisting.** Vitest hoists `vi.mock` to the top of the file. Factories must not reference top-level variables declared with `const`/`let` (use `vi.hoisted` or create mocks inside the factory). Put imports of mocked modules normally at the top; Vitest routes them through the mock registry.

## Custom matchers and `@testing-library/jest-dom`

**Runtime setup.** In a TypeScript setup file listed in `test.setupFiles` (merging both Jest `setupFiles` and `setupFilesAfterEnv`):

```ts
import '@testing-library/jest-dom/vitest';
import { expect } from 'vite-plus/test';

expect.extend({
  toBePositive(received: number) {
    const pass = typeof received === 'number' && received > 0;
    return { pass, message: () => `expected ${received} to be positive` };
  },
});
```

Use the `/vitest` entry (`@testing-library/jest-dom/vitest`), **not** `'@testing-library/jest-dom'`: the root entry registers on Jest's global `expect` (and references Jest's `expect` global), so tests run by `vp test` fail with `expect is not defined` or missing matchers. This holds with both jest-dom 6 and jest-dom 8.

**Custom matcher types.** A Jest `declare namespace jest` block does not augment Vitest. Replace legacy `Assertion<T> extends CustomMatchers<T>` declarations when migrating to Vitest 5. The first parameter of `Matchers<R, T>` is the assertion result and the second is the received value.

Declare synchronous matchers with return type `R`. For example, `expect(5)` uses `Assertion<void, number>`, so `toBePositive()` below returns `void` in a direct assertion. A matcher that always runs asynchronously must return `Promise<void>` even in a direct assertion.

```ts
import 'vite-plus/test';

declare module 'vite-plus/test' {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    toBePositive(): R;
  }
}
```

Without a direct `vitest` dependency, use `vite-plus/test` for both the import and the augmentation as shown above. If you keep `declare module 'vitest'`, the package containing the declaration needs a direct `vitest` dependency pinned to Vite+'s exact bundled version.

Verify the return type in a TypeScript test with `npm run typecheck`. This check catches an accidental `any` even when the matcher enforces its arguments.

```ts
import { expect, expectTypeOf } from 'vite-plus/test';

expectTypeOf(expect(5).toBePositive()).toEqualTypeOf<void>();
```

`vp lint` reports the legacy patterns above through `vite-plus/vitest-matcher-types`, enabled by default when a `vite.config.*` has a `lint` block. It links to this guide when `tsc --noEmit` misses the wrong result type. Set that rule to `'off'` in `rules` or a shared `extends` entry, or use `overrides` for matching files, when intentionally maintaining compatibility declarations for another test-runner version.

**`jest-dom` and TypeScript `skipLibCheck`.** Keep `tsconfig.json` `compilerOptions.types` free of `'jest'` and `'@testing-library/jest-dom'` root types (those augment Jest). Include the TypeScript setup file above in `tsconfig.json` to load the matcher declarations. If TypeScript excludes the setup file, add `@testing-library/jest-dom/vitest` to `compilerOptions.types` and keep the runtime import. If `tsc --noEmit` reports `TS2428` inside `node_modules/@testing-library/jest-dom` or `node_modules/vitest`, upgrade jest-dom to `8.0.0` or later: jest-dom `6.x` and `7.x` declare `Assertion<T = any>` while Vitest 5 declares `Assertion<R, T>`. `TS2320` can remain with every version, because `@vitest/browser` declares different signatures for some jest-dom matchers. In that case, set `compilerOptions.skipLibCheck: true` and verify matcher types with type-checked `.ts` probe files (never `.d.ts`, which `skipLibCheck` skips), including `@ts-expect-error` negative cases. If TypeScript rejects valid calls such as `toHaveTextContent(/pattern/)`, [load the jest-dom types first](./vitest-v5.md#review-checklist). Avoid `@types/jest` workarounds.

## Type check, snapshots, and validation

- Keep `typescript` installed. Remove `'jest'` from `tsconfig.json` `compilerOptions.types`. With `skipLibCheck: false`, `@types/node` should be present if tests use `process`.
- Review inline and external snapshot differences. Run `vp test run` with `CI=true` to fail on missing or mismatched snapshots. In a POSIX shell, use `CI=true vp test run`.
- Run `npm run typecheck` (`tsc --noEmit`), `vp test run`, `vp lint`, `vp fmt --check`, and `vp build` (or `vp pack`) after deleting Jest files and packages.
