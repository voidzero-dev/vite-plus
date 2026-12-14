# implode_zsh_empty_interactive_branch

Zsh accepts an empty branch, so cleanup removes the only source line of an interactive branch.

## `vpt write-file $HOME/.zshenv 'if [[ -o interactive ]]; then
  . "$HOME/.vite-plus/env"
fi
'`


## `vp implode --yes`


## `vpt print-file $HOME/.zshenv`

```
if [[ -o interactive ]]; then
fi
```

## `zsh -f -i -c '. "$HOME/.zshenv"; print ok'`

An interactive shell without system startup files loads the profile without errors

```
ok
```
