# migration_oxc_config_files_full

An earlier migration wrote default blocks to `vite.config.ts` and ignored the TypeScript configs. An upgrade points to `--full`, which connects them.

## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vpt json-edit package.json scripts '{ "format": "vp fmt --config oxfmt.config.ts --check src", "lint": "vp lint -c oxlint.config.ts src" }'`


## `vpt write-file vite.config.ts 'import { defineConfig } from '\''vite-plus'\''

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [{ name: '\''vite-plus'\'', specifier: '\''vite-plus/oxlint-plugin'\'' }],
    rules: {
      '\''vite-plus/prefer-vite-plus-imports'\'': '\''error'\'',
      '\''vite-plus/vitest-matcher-types'\'': '\''error'\'',
    },
    options: { typeAware: true, typeCheck: true },
  },
})
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
• Skipped editor, hooks, and lint setup. Run `vp migrate --full` to apply them.
! Warnings:
  - Kept oxlint because `vp lint` does not read oxlint.config.ts. Scripts that use it still run oxlint. Run `vp migrate --full` to merge it.
  - Kept oxfmt because `vp fmt` does not read oxfmt.config.ts. Scripts that use it still run oxfmt. Run `vp migrate --full` to merge it.
→ Manual follow-up:
  - Review the formatting and lint changes.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite   → <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
• Package manager settings configured
```

## `vpt print-file package.json vite.config.ts oxlint.config.ts`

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
```

## `vp run lint`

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

```
VITE+ - The Unified Toolchain for the Web

$ vp fmt --config vite.config.ts --check src ⊘ cache disabled
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```
