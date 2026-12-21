# pnpm10_upgrade_peer_identity_and_test_cache

The pnpm 10 upgrade preserves the utility package's public Vite peer range and runs its direct Vitest with the same core and runner as Vite+.

## `vpt json-edit package.json packageManager pnpm@10.33.0`


## `vpt json-edit packages/utils/package.json peerDependencies.vite ^7`


## `vpt json-edit packages/utils/package.json devDependencies.@vitest/ui 5.1.2`


## `vp migrate --no-interactive`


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

Second run must hit the cache.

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

## `vp migrate --no-interactive`


## `node check-identity.mjs`

Repeated migration preserves the public peer range and the installed runner identity.

```
All packages share one Vite+, bundled Vite, and Vitest instance
```
