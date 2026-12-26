# migration_oxc_config_files_replaced

The exported object replaces a `lint` block in the config that it spreads, so migration does not import `oxlint.config.ts`. The lint script must not pass.

## `vpt rm oxfmt.config.ts`


## `vpt json-edit package.json scripts '{ "lint": "oxlint -c oxlint.config.ts src/log.ts" }'`


## `vpt write-file src/log.ts 'console.log('\''hello'\'')
'`


## `vpt write-file vite.config.ts 'import { defineConfig, type ConfigEnv } from '\''vite'\''

const app = defineConfig(() => ({ server: { port: 3000 } }))

export default (env: ConfigEnv) => ({
  ...app(env),
  lint: { rules: { '\''no-debugger'\'': '\''error'\'' as const } },
})
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 1 file had imports rewritten
! Warnings:
  - `vp lint` does not read oxlint.config.ts, and migration could not add it to vite.config.ts. Import it there as the lint config.
  - The lint command in package.json passes oxlint.config.ts with -c. `vp lint` and `vp fmt` accept only a Vite config there.
```

## `vpt print-file package.json vite.config.ts oxlint.config.ts`

```
{
  "name": "migration-oxc-config-files",
  "private": true,
  "type": "module",
  "scripts": {
    "lint": "vp lint -c oxlint.config.ts src/log.ts"
  },
  "devDependencies": {
    "oxlint": "latest",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
import { defineConfig, type ConfigEnv } from "vite-plus";

const app = defineConfig(() => ({
  fmt: {},
  server: { port: 3000 },
}));

export default (env: ConfigEnv) => ({
  ...app(env),
  lint: { rules: { "no-debugger": "error" as const } },
});
import { defineConfig } from "oxlint";

export default defineConfig({
  // Use the logger instead.
  rules: { "no-console": "error" },
});
```

## `vp run lint`

The command reports the config that it cannot use.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

$ vp lint -c oxlint.config.ts src/log.ts ⊘ cache disabled
Failed to parse oxlint configuration file.

  × Expected a `lint` field in the default export of <workspace>/oxlint.config.ts
```
