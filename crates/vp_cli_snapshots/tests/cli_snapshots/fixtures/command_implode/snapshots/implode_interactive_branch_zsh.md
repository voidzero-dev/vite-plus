# implode_interactive_branch_zsh

Cleanup removes the source line from an interactive branch and keeps the other command in it.

## `vpt write-file $HOME/.zshrc 'if [[ -o interactive ]]; then
  export EDITOR=vim
  . "$HOME/.vite-plus/env"
fi
'`


## `vp implode --yes`


## `vpt print-file $HOME/.zshrc`

```
if [[ -o interactive ]]; then
  export EDITOR=vim
fi
```

## `zsh -f -i -c '. "$HOME/.zshrc"; echo EDITOR=$EDITOR'`

An interactive shell without system startup files loads the profile without errors and sets EDITOR

```
EDITOR=vim
```
