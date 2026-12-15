# command_self_setup_external_foreign_version_dir

Standalone setup refuses to install into another tool's directory that has the version's name.

## `vpt mkdir -p external home/external-test`


## `vpt write-file home/external-test/package.json '{"name":"other-tool"}'`


## `vpt cp $VP_HOME/bin/vp external/vp`


## `vpt chmod +x external/vp`


## `VP_HOME=${workspace}/home VP_NODE_MANAGER=no ./external/vp --help`

**Exit code:** 1

```
error: Setup error: Vite+ could not verify <workspace>/home/external-test as its installation. Check its contents and permissions, or choose a dedicated Vite+ data directory.
```

## `vpt print-file home/external-test/package.json`

```
{"name":"other-tool"}
```

## `vpt stat-file home/external-test/bin --assert missing`

```
home/external-test/bin: missing
```
