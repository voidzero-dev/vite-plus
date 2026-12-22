# migration_varlock

varlock and its Vite integration come from local stub packages so the install stays offline

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

the varlock Vite setup should migrate automatically

```
VITE+ - The Unified Toolchain for the Web

● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 file had imports rewritten
• varlock setup migrated to Vite+ (`vp dotenv`): run `vp dotenv init` next to .env.schema to set up its types file
```

## `vpt print-file vite.config.ts`

Vite+ adds the varlock integration, so varlockVitePlugin() is gone

```
import { defineConfig } from 'vite-plus';

export default defineConfig({
  fmt: {},
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
});
```

## `vpt print-file .env.schema`

the schema stays as it is

```
# @defaultSensitive=false @currentEnv=$APP_ENV
# @generateTsTypes(path=env.d.ts)
# ---

# @type=enum(development, production)
APP_ENV=development

# @type=url
VITE_API_URL=http://localhost:3000
```

## `vpt print-file package.json`

nothing else uses the integration, so it is gone; the project keeps varlock

```
{
  "name": "migration-varlock",
  "type": "module",
  "dependencies": {
    "varlock": "file:.fixture/varlock"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```
