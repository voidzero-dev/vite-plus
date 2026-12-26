# command_pm_approve_builds_bun

## `vp pm approve-builds`

bun no-args: prints contextual note, exit 0

```
note: bun pm trust requires package names. Run `bun pm untrusted` to see which packages are pending, then pass them explicitly: `vp pm approve-builds <pkg> [<pkg>...]` or `vp pm approve-builds --all`.
```

## `vp pm approve-builds !core-js`

deny-only: prints deny warn, no redundant note

```
warn: bun does not support denylisting build scripts. Packages outside `trustedDependencies` in package.json are already denied by default. Skipping: core-js
```

## `vp pm approve-builds --all`

forwards bun pm trust --all (errors on empty project — no lockfile)

**Exit code:** 1

```
bun pm trust <version> (<hash>)
error: Lockfile not found
```
