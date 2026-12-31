# unmanaged_vitest_without_vite

## `vpt json-edit package.json devDependencies '{"@vitest/ui":"4.0.13","vitest":"4.0.13"}'`


## `vp migrate --no-interactive`


## `vpt print-file package.json`

The project keeps its Vitest and @vitest/ui versions without gaining a direct Vite dependency.

```
{
  "devDependencies": {
    "@vitest/ui": "<version>",
    "vitest": "<version>",
    "vite-plus": "catalog:"
  },
  "name": "migration-vitest-unmanaged-override",
  "scripts": {
    "test": "vp test",
    "prepare": "(vp config || echo skipped)"
  }
}
```

## `vp migrate --no-interactive`


## `vpt print-file package.json`

```
{
  "devDependencies": {
    "@vitest/ui": "<version>",
    "vitest": "<version>",
    "vite-plus": "catalog:"
  },
  "name": "migration-vitest-unmanaged-override",
  "scripts": {
    "test": "vp test",
    "prepare": "(vp config || echo skipped)"
  }
}
```
