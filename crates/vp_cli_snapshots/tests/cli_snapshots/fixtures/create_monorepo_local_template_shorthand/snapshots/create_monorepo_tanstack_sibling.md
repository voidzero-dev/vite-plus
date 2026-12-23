# create_monorepo_tanstack_sibling

## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vpt write-file packages/ui/src/index.ts 'console.log("hi");
'`


## `cd packages/ui && vp check --continue-on-error src`

The UI package requires single quotes and forbids console.log.

**Exit code:** 1

```
error: Formatting issues found
src/index.ts (<duration>)

Found formatting issues in 1 file (<duration>, <n> threads). Run `vp check --fix` to fix them.
error: Lint issues found
× eslint(no-console): Unexpected console statement.
   ╭─[src/index.ts:1:1]
 1 │ console.log("hi");
   · ───────────
   ╰────
  help: Delete this console statement.

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
```

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks -- web @tanstack/react-start`


## `cd packages/ui && vp check --continue-on-error src`

Creating web keeps both UI diagnostics.

**Exit code:** 1

```
error: Formatting issues found
src/index.ts (<duration>)

Found formatting issues in 1 file (<duration>, <n> threads). Run `vp check --fix` to fix them.
error: Lint issues found
× eslint(no-console): Unexpected console statement.
   ╭─[src/index.ts:1:1]
 1 │ console.log("hi");
   · ───────────
   ╰────
  help: Delete this console statement.

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
```

## `vp migrate --full --no-interactive --no-agent --no-editor --no-hooks`


## `cd packages/ui && vp check --continue-on-error src`

Full migration also keeps both UI diagnostics.

**Exit code:** 1

```
error: Formatting issues found
src/index.ts (<duration>)

Found formatting issues in 1 file (<duration>, <n> threads). Run `vp check --fix` to fix them.
error: Lint issues found
× eslint(no-console): Unexpected console statement.
   ╭─[src/index.ts:1:1]
 1 │ console.log("hi");
   · ───────────
   ╰────
  help: Delete this console statement.

Found 1 error and 0 warnings in 1 file (<duration>, <n> threads)
```
