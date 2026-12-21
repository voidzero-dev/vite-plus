# pnpm_peer_identity_and_test_cache

The root's direct Vitest and the utility package's bundled Vitest must share the app's core and runner, and test tasks must cache.

## `vpt json-edit package.json devDependencies.@vitest/ui 5.1.2`


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`


## `vp install --ignore-scripts`


## `node check-identity.mjs`

```
All packages share one Vite+, bundled Vite, and Vitest instance
```

## `cd packages/utils && vp run test`

First run populates the test cache.

```
VITE+ - The Unified Toolchain for the Web

~/packages/utils$ vp test run

 RUN  <version> <workspace>/packages/utils

 ✓ identity.test.ts (1 test) <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
       Seed  <seed>
      Cache  1 transformed · saved to ../../node_modules/.vitest-cache
   Start at  <time>
   Duration  <duration> (<timing>)
```

## `cd packages/utils && vp run test`

Second run must hit the cache, without tracking Vite's temporary config as an input.

```
VITE+ - The Unified Toolchain for the Web

~/packages/utils$ vp test run ◉ cache hit, replaying

 RUN  <version> <workspace>/packages/utils

 ✓ identity.test.ts (1 test) <duration>

 Test Files  1 passed (1)
      Tests  1 passed (1)
       Seed  <seed>
      Cache  1 transformed · saved to ../../node_modules/.vitest-cache
   Start at  <time>
   Duration  <duration> (<timing>)

---
vp run: cache hit, <duration> saved.
```
