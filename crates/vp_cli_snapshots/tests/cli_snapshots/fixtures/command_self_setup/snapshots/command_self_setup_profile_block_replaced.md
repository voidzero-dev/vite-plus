# command_self_setup_profile_block_replaced

## `vpt mkdir -p external home user`


## `vpt cp $VP_HOME/bin/vp external/vp`


## `vpt chmod +x external/vp`


## `vpt write-file user/.bashrc '# Existing shell configuration

# Vite+ bin (https://viteplus.dev)
. "/previous/vite-plus/env"

export AFTER_VITE_PLUS=1
'`

An earlier installation left its block in the profile


## `HOME=${workspace}/user VP_HOME=${workspace}/home VP_SELF_SETUP_SHELL=sh ./external/vp`

The installer updates the Vite+ block in place instead of adding a second one


## `vpt print-file user/.bashrc`

```
# Existing shell configuration

# Vite+ bin (https://viteplus.dev)
. "<workspace>/home/env"

export AFTER_VITE_PLUS=1
```
