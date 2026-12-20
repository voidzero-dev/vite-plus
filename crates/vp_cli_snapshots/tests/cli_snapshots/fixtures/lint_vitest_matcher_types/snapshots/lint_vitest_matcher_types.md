# lint_vitest_matcher_types

## `vp lint matchers.d.ts`

legacy declaration gets a concise migration hint without enabling unrelated import rewrites

**Exit code:** 1

```

  × vite-plus(vitest-matcher-types): Vitest 5 matcher declarations take two type parameters: the matcher result R first and received type T second. Use Matchers<R, T> and return R for sync matchers or Promise<void> for async matchers. See docs/guide/migrate-jest.md.
   ╭─[matchers.d.ts:8:13]
 7 │ declare module 'vite-plus/test' {
 8 │   interface Assertion<T = any> extends CustomMatchers<T> {}
   ·             ─────────
 9 │   interface AsymmetricMatchersContaining extends CustomMatchers {}
   ╰────

  × vite-plus(vitest-matcher-types): CustomMatchers<T> binds the received type as the matcher result. Declare matchers on Matchers<R, T> and return R for sync matchers or Promise<void> for async matchers. See docs/guide/migrate-jest.md.
   ╭─[matchers.d.ts:8:40]
 7 │ declare module 'vite-plus/test' {
 8 │   interface Assertion<T = any> extends CustomMatchers<T> {}
   ·                                        ─────────────────
 9 │   interface AsymmetricMatchersContaining extends CustomMatchers {}
   ╰────

Found 0 warnings and 2 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp lint modern.d.ts`

Vitest 5 Matchers<R, T> form passes

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vpt write-file vite.config.ts 'export default () => ({ lint: { rules: { eqeqeq: '\''error'\'' } } });
'`

```
```

## `vp check --no-fmt matchers.d.ts`

dynamic check config shares matcher defaults through the lint snapshot

**Exit code:** 1

```
error: Lint issues found
× vite-plus(vitest-matcher-types): Vitest 5 matcher declarations take two type parameters: the matcher result R first and received type T second. Use Matchers<R, T> and return R for sync matchers or Promise<void> for async matchers. See docs/guide/migrate-jest.md.
   ╭─[matchers.d.ts:8:13]
 7 │ declare module 'vite-plus/test' {
 8 │   interface Assertion<T = any> extends CustomMatchers<T> {}
   ·             ─────────
 9 │   interface AsymmetricMatchersContaining extends CustomMatchers {}
   ╰────

  × vite-plus(vitest-matcher-types): CustomMatchers<T> binds the received type as the matcher result. Declare matchers on Matchers<R, T> and return R for sync matchers or Promise<void> for async matchers. See docs/guide/migrate-jest.md.
   ╭─[matchers.d.ts:8:40]
 7 │ declare module 'vite-plus/test' {
 8 │   interface Assertion<T = any> extends CustomMatchers<T> {}
   ·                                        ─────────────────
 9 │   interface AsymmetricMatchersContaining extends CustomMatchers {}
   ╰────

Found 2 errors and 0 warnings in 1 file (<duration>, <n> threads)
```

## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\'';
export default defineConfig({ lint: { rules: { '\''vite-plus/vitest-matcher-types'\'': '\''off'\'' } } });
'`

```
```

## `vp lint matchers.d.ts`

explicit off remains authoritative

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
