# global_install_blocked_scripts_linked_folder

npm matches a folder by its real path, so the warning names the target of a symlink. The command keeps the path of the user.

## `vp env default npm@12.0.2`


## `node link-tool.mjs`


## `vp install -g ./linked-tool`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed local-tool 1.0.0
  Bins: local-tool
warn: npm blocked these install scripts:
  local-tool@1.0.0 (postinstall: node cli.cjs)
To allow them, add `<workspace>/local-tool` to the comma-separated `allow-scripts` list in your user .npmrc file and run `vp install -g <workspace>/linked-tool` again.
```

## `local-tool`

```
postinstall did not run
```

## `npm_config_install_links=true vp install -g ./linked-tool`

should name the same path if npm copies the folder

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed local-tool 1.0.0
  Bins: local-tool
warn: npm blocked these install scripts:
  local-tool@1.0.0 (postinstall: node cli.cjs)
To allow them, add `<workspace>/local-tool` to the comma-separated `allow-scripts` list in your user .npmrc file and run `vp install -g <workspace>/linked-tool` again.
```

## `node link-tool.mjs allow`

adds the path from the warning to the user `.npmrc`

```
```

## `vp install -g ./linked-tool`

```
info: Installing 1 global package with Node.js <version> and npm <version>
 Installed local-tool 1.0.0
  Bins: local-tool
```

## `local-tool`

```
postinstall ran
```
