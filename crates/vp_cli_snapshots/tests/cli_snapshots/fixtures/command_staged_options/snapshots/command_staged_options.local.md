# command_staged_options

Task changes to other tracked files are staged, --fail-on-changes keeps the fixes for review, and backslashes in commands stay literal.

## `git init`


## `git add package.json vite.config.ts fix.cjs args.cjs generated.md`


## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m init`


## `vpt write-file a.txt 'changed
'`


## `git add a.txt`


## `vp staged --fail-on-changes`

Fails because the task changed files.

**Exit code:** 1

```
✔ node fix.cjs
✖ Tasks modified files and --fail-on-changes was used!

✖ Failed because `--fail-on-changes` was used.
```

## `vpt print-file a.txt`

The task's fix stays in the working tree for review.

```
CHANGED
```

## `git show :a.txt`

The index keeps the original staged content.

```
changed
```

## `git for-each-ref refs/staged-backup/`

No backup is left behind.

```
```

## `vpt write-file a.txt 'changed
'`


## `vpt write-file generated.md 'generated v1
'`


## `vp staged`

Succeeds and stages the fixes.

```
✔ node fix.cjs
```

## `git diff --cached --name-only`

The generated file the task changed is staged too.

```
a.txt
generated.md
```

## `git -c 'user.name=Vite Plus' -c user.email=vite-plus@example.com commit -m fixed`


## `vpt write-file debug.log 'log
'`


## `git add debug.log`


## `vp staged --verbose`

The backslash reaches the command unchanged.

```
✔ node args.cjs scripts\lint.js

→ node args.cjs scripts\lint.js:
scripts\lint.js
```
