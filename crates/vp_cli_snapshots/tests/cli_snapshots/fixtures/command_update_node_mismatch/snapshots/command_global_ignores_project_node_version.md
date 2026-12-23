# command_global_ignores_project_node_version

Global packages use the default Node.js version, not the one the project declares.

## `vp env default 22.23.4`


## `vp install -g testnpm2@1.0.0`


## `vpt write-file .node-version 20.20.2`


## `vp update -g`

should find no Node.js mismatch

```
All global packages are up to date.
```

## `vp update -g testnpm2`

```
All global packages are up to date.
```

## `vp install -g testnpm2@1.0.0`

should reuse the installation

```
info: Installing 1 global package with Node.js <version>
Already installed testnpm2 1.0.0 (use --force to reinstall)
```

## `vpt grep-file $VP_HOME/packages/testnpm2.json '"node": "22.23.4"'`

```
<home>/.vite-plus/packages/testnpm2.json: found "\"node\": \"22.23.4\""
```

## `vpt write-file .node-version 99.0.0`


## `vp outdated -g --format list`

should work when the project's version does not exist

**Exit code:** 1

```
testnpm2 (global)
1.0.0 => 1.0.0 (latest: 1.0.1)
```
