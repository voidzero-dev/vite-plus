# command_pm_approve_builds_yarn

## `vp pm approve-builds`

warn and exit 0 (no-op on yarn)

```
warn: yarn (v1) runs lifecycle scripts by default. To restrict them, set `ignore-scripts=true` in .npmrc and rebuild approved packages with `vp pm rebuild <package>`.
```

## `vp pm approve-builds esbuild`

warn and exit 0 (no-op on yarn)

```
warn: yarn (v1) runs lifecycle scripts by default. To restrict them, set `ignore-scripts=true` in .npmrc and rebuild approved packages with `vp pm rebuild <package>`.
```

## `vp pm approve-builds --all`

reject the unsupported named option instead of succeeding through a Noop

**Exit code:** 1

```
yarn does not support --all.
```
