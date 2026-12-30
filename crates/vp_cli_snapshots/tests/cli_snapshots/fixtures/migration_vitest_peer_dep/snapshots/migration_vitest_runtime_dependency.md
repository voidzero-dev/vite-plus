# migration_vitest_runtime_dependency

## `vpt write-file package.json '{
  "name": "vitest-runner",
  "version": "1.0.0",
  "dependencies": { "vitest": "4.1.8" },
  "devDependencies": { "vite": "^8.0.0" }
}
'`


## `vpt write-file src/index.ts 'export { startVitest } from '\''vitest/node'\'';
'`


## `vp migrate --no-interactive`

a published package needs its vitest dependency at runtime

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt print-file package.json src/index.ts`

```
{
  "name": "vitest-runner",
  "version": "1.0.0",
  "dependencies": {
    "vitest": "catalog:"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "scripts": {
    "prepare": "vp config"
  }
}
export { startVitest } from 'vitest/node';
```
