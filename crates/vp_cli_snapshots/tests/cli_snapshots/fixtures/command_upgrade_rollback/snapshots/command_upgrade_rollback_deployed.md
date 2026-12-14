# command_upgrade_rollback_deployed

A rollback holds the installation lock while an unmarked target completes in-place setup, so the child must not take that lock.

## `vpt mkdir external`


## `vpt cp $VP_HOME/bin/vp external/vp`


## `vpt chmod +x external/vp`


## `VP_HOME=${workspace}/home VP_VERSION=rollback-a ./external/vp`

Deploy the first version


## `VP_HOME=${workspace}/home VP_VERSION=rollback-b ./external/vp`

Deploy the second version, which records the first as the rollback target


## `VP_HOME=${workspace}/home vp upgrade --check --rollback`

Reject conflicting options without switching versions

**Exit code:** 2

```
error: the argument '--check' cannot be used with '--rollback'

Usage: vp upgrade --check [VERSION]

For more information, try '--help'.
```

## `vpt print-file home/.previous-version`

```
rollback-a
```

## `vpt rm home/rollback-a/bin/.vp-setup-complete`

The rollback target must run in-place setup during the shim refresh


## `vpt write-file home/rollback-a/target.txt rollback-a`


## `vpt mkdir home/current.new`

Block the link swap without breaking either installation


## `VP_HOME=${workspace}/home vp upgrade --rollback --silent`

**Exit code:** 1

```
error: I/O error: File exists (os error 17)
```

## `vpt print-file home/.previous-version`

```
rollback-a
```

## `vpt stat-file home/current/bin/.vp-setup-complete --assert file`

```
home/current/bin/.vp-setup-complete: file
```

## `vpt rm -r home/current.new`

Retry the same rollback after unblocking the link swap


## `VP_HOME=${workspace}/home vp upgrade --rollback`

A deadlock fails this step by timeout


## `vpt print-file home/.previous-version`

```
rollback-b
```

## `vpt print-file home/current/target.txt`

```
rollback-a
```

## `vpt stat-file home/rollback-a/bin/.vp-setup-complete --assert file`

```
home/rollback-a/bin/.vp-setup-complete: file
```
