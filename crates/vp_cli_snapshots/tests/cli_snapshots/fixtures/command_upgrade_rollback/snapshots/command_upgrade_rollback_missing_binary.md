# command_upgrade_rollback_missing_binary

A rollback target without its vp binary fails and leaves `current` and `.previous-version` unchanged.

## `vpt mkdir external`


## `vpt cp $VP_HOME/bin/vp external/vp`


## `vpt chmod +x external/vp`


## `VP_HOME=${workspace}/home VP_VERSION=rollback-a ./external/vp`

Deploy the first version


## `VP_HOME=${workspace}/home VP_VERSION=rollback-b ./external/vp`

Deploy the second version, which records the first as the rollback target


## `vpt rm home/rollback-a/bin/vp`

Break the rollback target but keep its directory


## `VP_HOME=${workspace}/home vp upgrade --rollback --silent`

**Exit code:** 1

```
error: Upgrade error: Previous version (rollback-a) has no vp binary. Cannot rollback.
```

## `vpt print-file home/.previous-version`

```
rollback-a
```

## `vpt stat-file home/current/bin/vp --assert file`

```
home/current/bin/vp: file
```
