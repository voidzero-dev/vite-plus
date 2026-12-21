# command_staged_parity

Skipped commands print ↓, --no-stash hides partial edits and stages succeeded fixes on failure, empty commits do not roll back, and --diff-filter works without --diff.

## `git init`


## `vpt write-file a.txt 'line1
line2
line3
line4
line5
'`


## `vpt write-file note.md 'original
'`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file a.txt 'line1-staged
line2
line3
line4
line5
'`


## `vpt write-file b.fail 'fail
'`


## `git add a.txt b.fail`


## `vpt write-file a.txt 'line1-staged
line2
line3
line4
unstaged-line
'`


## `vp staged --no-stash --no-concurrent`

Runs a.txt fix then fails b.fail, printing ↓ for skipped command, staging a.txt fix, and restoring unstaged hunk.

**Exit code:** 1

```
⚠ Skipping backup because `--no-stash` was used. This might result in data loss.

✔ node edit.cjs
✖ node fail.cjs
↓ node should-skip.cjs
✖ Failed to run tasks for staged files!

✖ node fail.cjs:
intentional failure
```

## `git show :a.txt`

Succeeded task fix was staged even though a later task failed under --no-stash.

```
line1-FIXED
line2
line3
line4
line5
```

## `vpt print-file a.txt`

Hidden unstaged line was merged back cleanly.

```
line1-FIXED
line2
line3
line4
unstaged-line
```

## `git reset --hard HEAD`


## `vpt write-file note.md 'dirty
'`


## `git add note.md`


## `vp staged`

Reverting the only staged change prevents an empty commit without rolling back.

**Exit code:** 1

```
✔ node revert.cjs
✖ Prevented an empty git commit!

  ⚠ Prevented an empty git commit.
  Use the --allow-empty option to continue, or check your task configuration
```

## `git show :note.md`

The index keeps the formatter's revert (matches HEAD).

```
original
```

## `vpt write-file a.txt 'line1-staged
line2
line3
line4
line5
'`


## `vpt write-file fresh.txt 'line1-staged
'`


## `git add a.txt fresh.txt`


## `vp staged --diff-filter=A`

--diff-filter=A runs only on newly added fresh.txt, leaving modified a.txt untouched.

```
✔ node edit.cjs
```

## `git show :fresh.txt`

Added file was formatted.

```
line1-FIXED
```

## `git show :a.txt`

Modified file was skipped by --diff-filter=A.

```
line1-staged
line2
line3
line4
line5
```
