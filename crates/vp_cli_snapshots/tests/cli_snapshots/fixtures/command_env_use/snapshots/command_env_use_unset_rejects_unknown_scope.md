# command_env_use_unset_rejects_unknown_scope

## `vp env use 22.19.0 pnpm@10.19.0 --no-install`


## `vp env use --unset pnmp`

a misspelled package manager must not unset the Node.js version

**Exit code:** 1

```
error: invalid environment scope "pnmp"; expected node, pm, npm, pnpm, yarn, or bun
```

## `vp env use --unset node pnpm`

only one scope is accepted

**Exit code:** 1

```
error: use --unset accepts at most one scope
```

## `vpt print-file $VP_HOME/.session-node-version`

```
22.19.0
```

## `vpt print-file $VP_HOME/.session-pnpm-version`

```
10.19.0
```

## `vp env use --unset pnpm`

a valid scope unsets only that version

```
Reverted selected components to project environment resolution
```

## `vpt print-file $VP_HOME/.session-node-version`

```
22.19.0
```

## `vpt stat-file $VP_HOME/.session-pnpm-version --assert missing`

```
<home>/.vite-plus/.session-pnpm-version: missing
```
