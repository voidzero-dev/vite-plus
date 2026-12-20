# command_staged_functions

Function commands, parallel groups, and in-process task objects run like lint-staged's.

## `git init`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file a.txt 'a
'`


## `vpt write-file b.txt 'b
'`


## `vpt write-file notes.md 'notes
'`


## `vpt write-file data.json '{}
'`


## `git add a.txt b.txt notes.md data.json`


## `vp staged --verbose --no-concurrent`

Rules run in order; the parallel pair finishes second-first.

```
✔ node step.mjs a.txt,b.txt
✔ node step.mjs second --wait=first
✔ node step.mjs first --wait=second --delay=200
✔ node step.mjs last
✔ Check JSON in-process

→ node step.mjs a.txt,b.txt:
ran a.txt,b.txt

→ node step.mjs second --wait=first:
ran second

→ node step.mjs first --wait=second --delay=200:
ran first

→ node step.mjs last:
ran last

→ Check JSON in-process:
checked 1 file(s)
```

## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m checked`


## `vpt write-file x.bad 'x
'`


## `git add x.bad`


## `vp staged`

A task object that throws fails the run and reports what it threw.

**Exit code:** 1

```
✖ Reject bad files
✖ Failed to run tasks for staged files!
↓ Skipped staging changes from tasks…
✔ Done reverting to original state!

✖ Reject bad files:

'bad file'
```

## `git show :x.bad`

The index keeps the staged file.

```
x
```
