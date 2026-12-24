# migration_referenced_oxc_configs_generated

## `vpt rm .github/workflows/ci.yml`


## `vpt write-file package.json '{"private":true,"type":"module","scripts":{"prelint":"node prepare-lint.mjs","lint":"oxlint -c .oxlintrc.json src"},"devDependencies":{"oxlint":"^1.99.0","vite":"^8.0.0"}}'`


## `vpt write-file .oxlintrc.json '{"rules":{"no-console":"off"}}'`


## `vpt write-file ci.json '{"rules":{"no-console":"error"}}'`


## `vpt write-file prepare-lint.mjs 'import { copyFileSync } from '\''node:fs'\'';
copyFileSync('\''ci.json'\'', '\''.oxlintrc.json'\'');
'`


## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

A helper can write the config later, so the script keeps its flag

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied, 1 file had imports rewritten
! Warnings:
  - Kept .oxlintrc.json, still in use by prepare-lint.mjs, package.json. Vite+ commands without -c read the merged settings in the Vite config. Update these references, and delete the kept files when nothing else uses them.
```

## `vp run lint`

The script reports the rule that the helper wrote

**Exit code:** 1

```
$ node prepare-lint.mjs ⊘ cache disabled

$ vp lint -c .oxlintrc.json src ⊘ cache disabled

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello')
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.

---
vp run: 1/2 successful. (Run `vp run --last-details` for full details)
```
