# staged_reads_declared_rules

## `vpt cp declared.mjs vite.config.js`


## `git init --quiet`


## `git add input.txt`


## `git commit --quiet -m initial`


## `vpt write-file input.txt 'changed
'`


## `git add input.txt`


## `vp staged --verbose --no-stash`

Run the declared task function without letting a plugin replace it.

```
⚠ Skipping backup because `--no-stash` was used. This might result in data loss.

✔ vpt stat-file "<workspace>/input.txt"

→ vpt stat-file "<workspace>/input.txt":
<workspace>/input.txt: file
```
