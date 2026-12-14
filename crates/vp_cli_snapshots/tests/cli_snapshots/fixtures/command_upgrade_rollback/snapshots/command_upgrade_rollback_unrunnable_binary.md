# command_upgrade_rollback_unrunnable_binary

A rollback target whose vp binary cannot run fails and leaves `current` and `.previous-version` unchanged.

## `vpt mkdir external`


## `vpt cp $VP_HOME/bin/vp external/vp`


## `vpt chmod +x external/vp`


## `VP_HOME=${workspace}/home VP_VERSION=rollback-a ./external/vp`

Deploy the first version


## `VP_HOME=${workspace}/home VP_VERSION=rollback-b ./external/vp`

Deploy the second version, which records the first as the rollback target


## `vpt chmod 644 home/rollback-a/bin/vp`

Remove the execute permission from the rollback target


## `VP_HOME=${workspace}/home vp upgrade --rollback --silent`

**Exit code:** 1

```
error: Upgrade error: Cannot run the vp binary of the previous version (rollback-a) at <workspace>/home/rollback-a/bin/vp: Permission denied (os error 13). Cannot rollback.
```

## `vpt print-file home/.previous-version`

```
rollback-a
```

## `VP_SELF_SETUP_SUPPORT_CHECK=1 ./home/current/bin/vp`

The active binary still runs

```
vite-plus-self-setup-v1
```
