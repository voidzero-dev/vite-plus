# command_pm_approve_builds_npm

## `vp pm approve-builds`

warn and exit 0 (no-op on npm)

```
warn: npm runs lifecycle scripts by default. Upgrade to npm >= 11.16.0 for `npm approve-scripts`/`deny-scripts`, or set `ignore-scripts=true` in .npmrc and rebuild approved packages with `vp pm rebuild <package>`.
```

## `vp pm approve-builds esbuild`

warn and exit 0 (no-op on npm)

```
warn: npm runs lifecycle scripts by default. Upgrade to npm >= 11.16.0 for `npm approve-scripts`/`deny-scripts`, or set `ignore-scripts=true` in .npmrc and rebuild approved packages with `vp pm rebuild <package>`.
```

## `vp pm approve-builds --all`

reject the unsupported named option instead of succeeding through a Noop

**Exit code:** 1

```
npm < 11.16.0 does not support --all.
```
