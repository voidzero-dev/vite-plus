# command_staged_project_wide

A function after `vp check --fix` checks the whole project when a staged file can affect every file.

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file src/a.js 'export   const a = 2
'`


## `git add src/a.js`


## `vp staged`

A source file starts only `vp check --fix`.

```
✔ vp check --fix
```

## `vpt write-file src/a.js 'export   const a = 3
'`


## `vpt replace-file-content vite.config.ts ''\''no-console'\'': '\''off'\''' ''\''no-console'\'': '\''error'\'''`


## `git add -A`


## `vp staged`

The staged rule fails in src/b.js, which is not staged.

**Exit code:** 1

```
✔ vp check --fix
✖ vp check
✖ Failed to run tasks for staged files!
↓ Skipped staging changes from tasks…
✔ Done reverting to original state!

✖ vp check:
pass: All 4 files are correctly formatted (<duration>, <n> threads)
× eslint(no-console): Unexpected console statement.
   ╭─[src/b.js:1:1]
 1 │ console.log(1);
   · ───────────
   ╰────
  help: Delete this console statement.

Found 1 error and 0 warnings in 3 files (<duration>, <n> threads)
error: Lint issues found
```

## `vpt write-file src/b.js 'export const b = 1;
'`


## `git add -A`


## `vp staged`

The project check runs after the fixes, so the unformatted src/a.js passes.

```
✔ vp check --fix
✔ vp check
```

## `git show :src/a.js`

The fix is staged.

```
export const a = 3;
```
