# migration_varlock_workspace

The workspace root declares the integration, and only the config of a package uses it: one run removes the call and the dependency.

## `vpt write-file pnpm-workspace.yaml 'packages:
  - apps/*
'`


## `vpt rm vite.config.ts`


## `vpt rm .env.schema`


## `vpt write-file apps/web/package.json '{
  "name": "web",
  "private": true,
  "type": "module"
}
'`


## `vpt write-file apps/web/.env.schema '# @defaultSensitive=false
# ---

# @type=port
PORT=3000
'`


## `vpt write-file apps/web/vite.config.mjs 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite'\'';

export default defineConfig({
  plugins: [varlockVitePlugin()],
});
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

no warning that the package still uses the dependency of the root

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
● varlock Vite integration detected. Auto-migrating to Vite+...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 1 config update applied, 1 file had imports rewritten
• varlock setup migrated to Vite+ (`vp dotenv`): run `vp dotenv init` next to .env.schema to set up its types file
```

## `vpt print-file apps/web/vite.config.mjs`

the plugin call is gone

```
import { defineConfig } from 'vite-plus';

export default defineConfig({});
```

## `vpt grep-file package.json @varlock/vite-integration`

the root does not list the integration

**Exit code:** 1

```
package.json: missing "@varlock/vite-integration"
pattern not found
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

a second run finds no varlock setup to migrate

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. Run `vp env pin` to declare it explicitly.
This project is already using Vite+! Happy coding!
```
