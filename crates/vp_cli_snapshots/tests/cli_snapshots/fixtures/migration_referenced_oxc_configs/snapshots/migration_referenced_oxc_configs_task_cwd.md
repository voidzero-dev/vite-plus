# migration_referenced_oxc_configs_task_cwd

## `vpt write-file .oxlintrc.json '{"rules":{"no-console":"off"}}'`


## `vpt write-file examples/.oxlintrc.json '{"rules":{"no-console":"error"}}'`


## `vpt write-file examples/index.js console.log(1);`


## `vpt write-file vite.config.ts 'export default { run: { tasks: { '\''lint-example'\'': { cwd: '\''examples'\'', command: '\''vp lint -c .oxlintrc.json index.js'\'', cache: false } } } };'`


## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

A task can run in another directory, so its command stays unchanged

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
! Warnings:
  - Kept .oxlintrc.json, still in use by .github/workflows/ci.yml, vite.config.ts, package.json. Vite+ commands without -c read the merged settings in the Vite config. Update these references, and delete the kept files when nothing else uses them.
```

## `vp run lint-example`

The task still uses the config in its own directory

**Exit code:** 1

```
~/examples$ vp lint -c .oxlintrc.json index.js ⊘ cache disabled

  × eslint(no-console): Unexpected console statement.
   ╭─[index.js:1:1]
 1 │ console.log(1)
   · ───────────
   ╰────
  help: Delete this console statement.

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
