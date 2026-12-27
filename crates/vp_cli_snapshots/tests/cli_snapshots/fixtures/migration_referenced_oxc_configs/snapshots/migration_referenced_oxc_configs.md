# migration_referenced_oxc_configs

## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

Both configs merge, and the CI workflow keeps .oxlintrc.json

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied, 1 file had imports rewritten
! Warnings:
  - Kept .oxlintrc.json, still in use by .github/workflows/ci.yml, package.json. Vite+ commands without -c read the merged settings in the Vite config. Update these references, and delete the kept files when nothing else uses them.
```

## `vpt print-file package.json`

Only the script of the removed config changes

```
{
  "name": "migration-referenced-oxc-configs",
  "private": true,
  "type": "module",
  "scripts": {
    "lint": "vp lint -c .oxlintrc.json src",
    "fmt": "vp fmt --check src"
  },
  "devDependencies": {
    "vite": "catalog:",
    "vite-plus": "catalog:"
  }
}
```

## `vpt print-file vite.config.ts`

```
// vp migrate: merged .oxlintrc.json (909786d3a515c2c1fd40291aa4e18aa5).
import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: {
    semi: false,
    singleQuote: true,
  },
  lint: {
    rules: {
      'no-console': 'error',
      'vite-plus/prefer-vite-plus-imports': 'error',
      'vite-plus/vitest-matcher-types': 'error',
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [
      {
        name: 'vite-plus',
        specifier: 'vite-plus/oxlint-plugin',
      },
    ],
  },
})
```

## `vpt stat-file .oxlintrc.json --assert file`

```
.oxlintrc.json: file
```

## `vpt stat-file .oxfmtrc.json --assert missing`

```
.oxfmtrc.json: missing
```

## `vp run lint`

The script still uses the kept config

**Exit code:** 1

```
$ vp lint -c .oxlintrc.json src ⊘ cache disabled

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello')
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp run fmt`

The script uses the migrated format options

```
$ vp fmt --check src ⊘ cache disabled
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```

## `vp lint -c .oxlintrc.json src`

The command in the CI workflow still works

**Exit code:** 1

```
note: You are running `vp lint` as a Vite+ built-in command. If you meant to run the lint npm script, use `vpr lint` instead.

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello')
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
