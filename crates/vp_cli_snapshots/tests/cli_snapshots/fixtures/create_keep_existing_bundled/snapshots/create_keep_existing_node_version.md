# create_keep_existing_node_version

## `vp env default 22.23.4`


## `vp env off npm`


## `vpt write-file node-repo/.node-version '22.23.4
'`


## `PATH=${VP_HOME}/bin${PATH_SEPARATOR}/usr/bin${PATH_SEPARATOR}/bin${PATH_SEPARATOR}${VP_HOME}/fallback-bin vp create @your-org:workspace --package-manager npm --no-interactive --no-agent --no-editor --no-git --no-hooks --directory node-repo --keep-existing`

without a system npm, the install accepts the npm version that the project declares

```
◇ Scaffolded node-repo
• Node <version>  npm <version>
✓ Dependencies installed in <duration>
→ Next: cd node-repo && vp run
```

## `vpt print-file node-repo/.node-version`

the existing version file stays

```
22.23.4
```

## `vpt grep-file node-repo/package.json 10.9.9`

the project declares the npm of that Node.js version

```
node-repo/package.json: found "10.9.9"
```

## `vpt stat-file $VP_HOME/package_manager/pnpm --assert missing`

the `pnpm-workspace.yaml` of the template downloads no pnpm

```
<home>/.vite-plus/package_manager/pnpm: missing
```
