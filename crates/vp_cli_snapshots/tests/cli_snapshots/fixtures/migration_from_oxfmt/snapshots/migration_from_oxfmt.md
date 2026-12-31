# migration_from_oxfmt

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied, 2 files had imports rewritten
```

## `vpt print-file package.json`

```
{
  "name": "migration-from-oxfmt",
  "type": "module",
  "devDependencies": {
    "vite-plus": "catalog:"
  },
  "scripts": {
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vpt print-file format.js`

```
import { format } from "vite-plus/fmt";

export async function formatSource(source) {
  return (await format("source.js", source)).code;
}
```

## `vpt print-file types.ts`

```
import type { FormatOptions } from 'vite-plus/fmt';

export const options: FormatOptions = { semi: true };
```
