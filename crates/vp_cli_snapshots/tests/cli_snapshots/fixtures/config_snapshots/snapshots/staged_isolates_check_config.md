# staged_isolates_check_config

## `git init --quiet`


## `git add input.js`


## `vp staged --no-stash`


## `vpt print-file evaluations.txt`

Staged and check each evaluate the config once.

```
evaluated
evaluated
```

## `vp check input.js`


## `vpt print-file evaluations.txt`

A separate invocation evaluates the config again.

```
evaluated
evaluated
evaluated
```
