# migration_referenced_oxc_configs_commands

## `git init`


## `vpt write-file .gitignore 'node_modules
'`


## `vpt rm .github/workflows/ci.yml`


## `vpt write-file package.json '{"private":true,"type":"module","scripts":{"lint":"vp exec oxlint src"},"devDependencies":{"oxfmt":"^0.84.0","oxlint":"^1.99.0","vite":"^8.0.0"}}'`


## `vpt write-file .oxlintrc.json '{"rules":{"no-console":"error"}}'`


## `vpt write-file vite.config.ts 'export default { staged: { '\''*.js'\'': '\''oxlint'\'' } };
'`


## `vp migrate --hooks --no-interactive --no-agent --no-editor`

The script and the staged rule still run oxlint, and nothing runs oxfmt

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
• Git hooks configured
! Warnings:
  - Kept .oxlintrc.json, still in use by package.json, vite.config.ts. Vite+ commands without -c read the merged settings in the Vite config. Update these references, and delete the kept files when nothing else uses them.
```

## `vpt print-file package.json`

The dependency on oxlint stays

```
{"private":true,"type":"module","scripts":{"lint":"vp exec oxlint src","prepare":"(vp config || echo skipped)"},"devDependencies":{"oxlint":"^1.99.0","vite":"catalog:","vite-plus":"catalog:"}}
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

The script reports the rule in the kept config

**Exit code:** 1

```
$ vp exec oxlint src ⊘ cache disabled

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello')
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```

## `git add src`


## `git commit -m 'Add a file'`

The commit hook reports it too

**Exit code:** 1

```
⚠ Skipping backup because there’s no initial commit yet. This might result in data loss.

✖ oxlint
✖ Failed to run tasks for staged files!

✖ oxlint:

  × eslint(no-console): Unexpected console statement.
   ╭─[src/index.js:1:1]
 1 │ console.log('hello')
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
VITE+ - pre-commit script failed (code 1)
```
