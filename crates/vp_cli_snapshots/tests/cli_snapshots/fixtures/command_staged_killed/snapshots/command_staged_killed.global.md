# command_staged_killed

The next run puts back the unstaged changes that a killed run had hidden.

## `git init`


## `vpt write-file a.txt 'one
two
'`


## `git add -A`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file a.txt 'ONE
two
'`


## `git add a.txt`


## `vpt write-file a.txt 'ONE
two
unstaged
'`


## `vp staged`

**Exit code:** 137

```
```

## `vpt print-file a.txt`

The killed run left the unstaged line hidden.

```
ONE
two
```

## `vp staged`

The next run restores it before it runs the tasks.

```
✔ An earlier run was killed. Restored the unstaged changes that it had hidden: a.txt

✔ node kill-once.cjs
```

## `vpt print-file a.txt`

The unstaged line is back.

```
ONE
two
unstaged
```

## `git show :a.txt`

The index keeps only the staged change.

```
ONE
two
```
