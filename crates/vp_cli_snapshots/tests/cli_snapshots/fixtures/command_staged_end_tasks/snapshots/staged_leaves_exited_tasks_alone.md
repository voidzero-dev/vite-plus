# staged_leaves_exited_tasks_alone

Windows can give the process ID of an exited task to an unrelated process, so lint-staged must not end it. The `taskkill.cmd` in the workspace replaces the system command and records its arguments.

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file a.txt 'changed
'`


## `git add a.txt`


## `vp staged`

The second task fails after the first one passed.

**Exit code:** 1

```
✔ vpt print linted
✖ node fail.mjs
✖ Failed to run tasks for staged files!
↓ Skipped staging changes from tasks…
✔ Done reverting to original state!

✖ node fail.mjs:
Task diagnostic
```

## `vpt stat-file taskkill.log --assert missing`

Both tasks have exited, so `taskkill` did not run.

```
taskkill.log: missing
```
