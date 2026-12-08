# implode_interactive_branch_bash

Cleanup removes the source line from an interactive branch and keeps the other command in it.

## `vpt write-file $HOME/.bashrc 'if [[ $- == *i* ]]; then
  export EDITOR=vim
  . "$HOME/.vite-plus/env"
fi
'`


## `vp implode --yes`


## `vpt print-file $HOME/.bashrc`

```
if [[ $- == *i* ]]; then
  export EDITOR=vim
fi
```

## `bash --norc -i -c '. "$HOME/.bashrc"; echo EDITOR=$EDITOR'`

An interactive shell without system startup files loads the profile without errors and sets EDITOR

```
EDITOR=vim
```
