# migration_vitest_declarations

A `declare module 'vitest'` stays in the packages whose tests use the globals of a referenced TypeScript config. It moves in a sibling package whose tests import the API.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 6 files had imports rewritten
! Warnings:
  - packages/mixed/src/vitest.d.ts: `declare module 'vitest'` stays for the `vitest` types in packages/mixed/src/a.test.ts, but packages/mixed/src/b.test.ts uses `vite-plus/test`. With two copies of Vitest, only one of them gets these types. Use the same entry in both files, or declare the types for both modules.
```

## `vpt print-file packages/globals/src/vitest.d.ts`

```
import 'vite-plus/test';

declare module 'vitest' {
  interface TestContext {
    user: string;
  }
}
```

## `vpt print-file packages/globals/package.json`

```
{
  "name": "globals",
  "private": true,
  "devDependencies": {
    "vitest": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file packages/imports/src/vitest.d.ts`

```
import 'vite-plus/test';

declare module 'vite-plus/test' {
  interface TestContext {
    user: string;
  }
}
```

## `vpt print-file packages/imports/src/b.js`

```
/** @param {import('vite-plus/test').TestContext} context */
export const userOf = (context) => context.user;
```

## `vpt print-file packages/imports/package.json`

```
{
  "name": "imports",
  "private": true,
  "devDependencies": {
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file packages/mixed/src/vitest.d.ts`

```
import 'vite-plus/test';

declare module 'vitest' {
  interface TestContext {
    user: string;
  }
}
```

## `vpt print-file packages/mixed/package.json`

```
{
  "name": "mixed",
  "private": true,
  "devDependencies": {
    "vitest": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
