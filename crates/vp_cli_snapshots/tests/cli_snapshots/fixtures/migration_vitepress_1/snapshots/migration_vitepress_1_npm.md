# migration_vitepress_1_npm

## `vp migrate --no-interactive`

VitePress 1 does not support Vite 8

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied
```

## `vpt print-file package.json`

VitePress 1 keeps Vite 5

```
{
  "name": "migration-vitepress-1",
  "scripts": {
    "docs:build": "vitepress build docs",
    "prepare": "(vp config || echo skipped)"
  },
  "devDependencies": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vitepress": "^1.6.4",
    "vite-plus": "<version>"
  },
  "packageManager": "npm@11.7.0",
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vitepress": {
      "vite": "^5.4.14"
    }
  }
}
```

## `vp migrate --no-interactive`

a second run changes nothing

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
