# migration_oxc_config_files

The project configures Oxlint and Oxfmt in TypeScript files. `vp lint` and `vp fmt` read only `vite.config.ts`, so migration must import the files there.

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 3 config updates applied
```

## `vpt print-file package.json vite.config.ts oxlint.config.ts oxfmt.config.ts`

```
{
  "name": "migration-oxc-config-files",
  "private": true,
  "type": "module",
  "scripts": {
    "format": "vp fmt --config vite.config.ts --check src",
    "lint": "vp lint -c vite.config.ts src"
  },
  "devDependencies": {
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
import oxfmtConfig from './oxfmt.config.js'
import type { OxlintConfig } from 'vite-plus/lint'
import oxlintConfig from './oxlint.config.js'
import { defineConfig } from 'vite-plus'

const lintConfig: OxlintConfig = oxlintConfig

export default defineConfig({
  fmt: oxfmtConfig,
  lint: {
    ...lintConfig,
    options: {
      typeAware: true,
      typeCheck: lintConfig.options?.typeAware !== false,
      ...lintConfig.options,
    },
    jsPlugins: [
      ...(lintConfig.jsPlugins ?? []),
      { name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' },
    ],
    rules: {
      'vite-plus/prefer-vite-plus-imports': 'error',
      'vite-plus/vitest-matcher-types': 'error',
      ...lintConfig.rules,
    },
  },
})
import type { OxlintConfig } from 'vite-plus/lint'

export default {
  // Use the logger instead.
  rules: { 'no-console': 'error' },
} satisfies OxlintConfig
import type { OxfmtConfig } from 'vite-plus/fmt'

export default {
  semi: false,
  singleQuote: true,
} satisfies OxfmtConfig
```

## `vp run lint`

The rule of the project and the type check both report an error.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

$ vp lint -c vite.config.ts src ⊘ cache disabled

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.ts:1:1]
 1 │ console.log('hello')
   · ───────────
 2 │
   ╰────
  help: Delete this console statement.

  × typescript(TS2322): Type 'string' is not assignable to type 'number'.
   ╭─[src/index.ts:3:14]
 2 │
 3 │ export const count: number = 'one'
   ·              ─────
   ╰────

Found 0 warnings and 2 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp run format`

Oxfmt uses single quotes and no semicolons.

```
VITE+ - The Unified Toolchain for the Web

$ vp fmt --config vite.config.ts --check src ⊘ cache disabled
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```

## `vp check vite.config.ts oxlint.config.ts oxfmt.config.ts`

The migrated configs pass the type check.

```
VITE+ - The Unified Toolchain for the Web

pass: All 3 files are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 3 files (<duration>, <n> threads)
```

## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

Another migration has nothing to change.

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
