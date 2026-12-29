# command_pm_approve_builds_pnpm10

## `vp pm approve-builds --all`

forwards to pnpm approve-builds --all (nothing to approve)

```
There are no packages awaiting approval
```

## `vp pm approve-builds esbuild fsevents`

pnpm 10 ignores package names, so vp rejects them

**Exit code:** 1

```
Approving or denying packages by name requires pnpm >= 11.0.0. Run `vp pm approve-builds` in a terminal to choose packages.
```
