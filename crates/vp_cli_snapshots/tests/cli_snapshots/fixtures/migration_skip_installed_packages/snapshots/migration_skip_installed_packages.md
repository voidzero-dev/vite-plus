# migration_skip_installed_packages

Without node_modules in .gitignore, migration rewrites project sources but leaves installed packages unchanged.

## `vpt write-file node_modules/some-lib/package.json '{"name":"some-lib"}
'`


## `vpt write-file node_modules/some-lib/index.js 'import { test } from '\''vitest'\'';
'`


## `vp migrate --no-interactive`

migration should rewrite project imports only

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied, 1 file had imports rewritten
```

## `vpt print-file src/app.test.ts`

the project source is rewritten

```
import { test } from 'vite-plus/test';

test('works', () => {});
```

## `vpt print-file node_modules/some-lib/index.js`

the installed package is unchanged

```
import { test } from 'vitest';
```
