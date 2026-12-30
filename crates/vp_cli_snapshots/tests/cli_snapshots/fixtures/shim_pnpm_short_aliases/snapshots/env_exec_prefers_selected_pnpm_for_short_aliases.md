# env_exec_prefers_selected_pnpm_for_short_aliases

## `vpt write-file package.json {}`


## `vpt write-file $VP_HOME/js_runtime/node/22.23.4/node.exe fixture`


## `vpt write-file $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm/bin/pnpm fixture`


## `vpt write-file $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm/bin/pnpm.ps1 'Write-Output '\''managed pnpm'\'''`


## `vpt write-file $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm/bin/pnpm.cmd '@echo managed pnpm'`


## `vpt write-file $VP_HOME/package_manager/pnpm/.cache-v1/10.18.0/$VPT_REGISTRY_KEY/pnpm/bin/pnpx.cmd '@echo managed pnpx'`


## `vpt write-file external/pn.cmd '@echo external pn'`


## `vpt write-file external/pnx.cmd '@echo external pnx'`


## `vp env off pnpm`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/external${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 --package-manager pnpm@10.18.0 pn --version`

```
managed pnpm
```

## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}${workspace}/external${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp env exec --node 22.23.4 --package-manager pnpm@10.18.0 pnx --version`

```
managed pnpx
```
