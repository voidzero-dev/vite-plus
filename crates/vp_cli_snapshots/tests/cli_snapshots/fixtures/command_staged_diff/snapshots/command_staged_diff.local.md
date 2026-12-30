# command_staged_diff

--diff checks the files of a range. It stages the fixes, but no changes that the user did not stage.

## `git init`


## `vpt write-file committed.txt 'old
'`


## `vpt write-file partial.txt 'one
two
three
four
'`


## `vpt write-file draft.txt 'one
two
three
four
'`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -q -m init`


## `vpt write-file committed.txt 'changed
'`


## `git add committed.txt`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -q -m change`


## `vpt write-file partial.txt 'staged
two
three
four
'`


## `git add partial.txt`


## `vpt write-file partial.txt 'staged
two
three
not staged
'`


## `vpt write-file draft.txt 'one
two
three
not staged
'`


## `vp staged --diff=HEAD~1`

Finds all three files.

```
⚠ Skipping backup because `--diff` was used.

✔ node fix.cjs
```

## `git status --short`

The fix of a committed file is staged.

```
M  committed.txt
 M draft.txt
MM partial.txt
```

## `git show :partial.txt`

The fix is staged, and the unstaged line is not.

```
STAGED
two
three
four
```

## `vpt print-file partial.txt`

The unstaged line is back.

```
STAGED
two
three
not staged
```

## `git show :draft.txt`

A file that only has unstaged changes is not staged.

```
one
two
three
four
```

## `vpt print-file draft.txt`

It has the fix on disk.

```
ONE
two
three
not staged
```
