# staged_ends_running_cmd_task

Package bins on Windows are `.cmd` files. When another task fails, lint-staged ends such a task together with the program that it started.

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file a.txt 'changed
'`


## `vpt write-file a.md 'changed
'`


## `git add a.txt a.md`


## `vp staged`

`slow` needs 60 seconds, longer than the timeout of this step.

**Exit code:** 1

```
✔ node wait-for-slow.mjs
✖ node fail.mjs
✖ slow
✖ Failed to run tasks for staged files!
↓ Skipped staging changes from tasks…
✔ Done reverting to original state!

✖ node fail.mjs:
Task diagnostic

✖ Task killed: slow
```
