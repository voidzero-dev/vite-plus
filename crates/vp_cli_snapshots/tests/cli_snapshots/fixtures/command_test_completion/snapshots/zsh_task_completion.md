# zsh_task_completion

## `vpt write-file package.json '{"name":"root","scripts":{"review-root":"vpt print root"}}'`


## `vpt write-file web/package.json '{"name":"web","scripts":{"review-web":"vpt print web"}}'`


## `zsh -f zsh_task_completion.zsh`

The installed Zsh functions complete vp run and vpr -C without Node.js

```
review-root
review-web
```

## `vpt stat-file $VP_HOME/js_runtime/node --assert missing`

```
<home>/.vite-plus/js_runtime/node: missing
```
