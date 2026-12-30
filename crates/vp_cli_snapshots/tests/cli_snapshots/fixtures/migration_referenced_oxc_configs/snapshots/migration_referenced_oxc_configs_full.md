# migration_referenced_oxc_configs_full

## `vpt rm .oxlintrc.json .oxfmtrc.json`


## `vpt write-file package.json '{"private":true,"type":"module","devDependencies":{"vite":"^8.0.0"}}'`

A script that names the configs would protect them before the merge


## `vpt write-file .github/workflows/ci.yml 'run: npx oxlint -c .oxlintrc.json src && npx oxfmt -c .oxfmtrc.json --check src'`


## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

The project uses Vite+ before it gets the configs


## `vpt write-file .oxlintrc.json '{"rules":{"no-console":"error"}}'`


## `vpt write-file .oxfmtrc.json '{"semi":false,"singleQuote":true}'`


## `vp migrate --full --no-interactive --no-agent --no-editor --no-hooks`

Both configs merge, and the CI workflow keeps them

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm
• 2 config updates applied
! Warnings:
  - Kept .oxlintrc.json, .oxfmtrc.json, still in use by .github/workflows/ci.yml. Vite+ commands without -c read the merged settings in the Vite config. Update these references, and delete the kept files when nothing else uses them.
```

## `vpt print-file vite.config.ts`

```
// vp migrate: merged .oxfmtrc.json.
// vp migrate: merged .oxlintrc.json (909786d3a515c2c1fd40291aa4e18aa5).
import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: { semi: false, singleQuote: true },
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

## `vp lint -c .oxlintrc.json src`

The lint command in the CI workflow still works

**Exit code:** 1

```

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello')
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `vp fmt -c .oxfmtrc.json --check src`

The format command in the CI workflow still works

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```

## `vp migrate --full --strict --no-interactive --no-agent --no-editor --no-hooks`

A second full run changes nothing and has no warnings

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```

## `vpt stat-file .oxlintrc.json --assert file`

```
.oxlintrc.json: file
```

## `vpt stat-file .oxfmtrc.json --assert file`

```
.oxfmtrc.json: file
```
