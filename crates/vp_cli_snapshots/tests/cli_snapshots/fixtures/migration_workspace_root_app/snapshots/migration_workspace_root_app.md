# migration_workspace_root_app

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

migrate a workspace whose root is an app

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 config update applied, 1 file had imports rewritten
• Inline Vite plugins wrapped with lazyPlugins for check/lint/fmt
```

## `vpt print-file package.json`

the script names the root

```
{
  "name": "migration-workspace-root-app",
  "private": true,
  "workspaces": [
    "packages/*"
  ],
  "type": "module",
  "scripts": {
    "dev": "vp dev --port 3000",
    "build": "vp -C . build",
    "preview": "vp -C . preview"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vp run build`

the root app still builds


## `vpt stat-file dist --assert dir`

```
dist: dir
```
