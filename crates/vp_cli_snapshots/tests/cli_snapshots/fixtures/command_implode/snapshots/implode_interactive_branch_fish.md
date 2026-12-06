# implode_interactive_branch_fish

Cleanup removes the source line from an interactive branch and keeps the other command in it.

## `vpt write-file $HOME/.config/fish/config.fish 'if status is-interactive
  set -gx EDITOR vim
  source "$HOME/.vite-plus/env.fish"
end
'`


## `vp implode --yes`


## `vpt print-file $HOME/.config/fish/config.fish`

```
if status is-interactive
  set -gx EDITOR vim
end
```

## `fish --no-config -i -c 'source ~/.config/fish/config.fish; echo EDITOR=$EDITOR'`

An interactive shell without system startup files loads the profile without errors and sets EDITOR

```
EDITOR=vim
```
