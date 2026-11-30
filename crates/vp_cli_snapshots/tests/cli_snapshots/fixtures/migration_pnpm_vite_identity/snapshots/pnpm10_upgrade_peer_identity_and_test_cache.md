# pnpm10_upgrade_peer_identity_and_test_cache

The pnpm 10 upgrade preserves dependency identity and caching when the root and utility use the bundled Vitest.

## `vpt json-edit package.json packageManager pnpm@10.33.0`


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
   Start at  <time>
   Duration  <duration> (<timing>)

---
vp run: cache hit, <duration> saved.
```

## `vp migrate --no-interactive`


## `node check-identity.mjs`

Repeated migration keeps Vite out of packages that only use the bundled Vitest.

```
All packages share one Vite+, bundled Vite, and Vitest instance
```
