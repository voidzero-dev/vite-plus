# command_pm_approve_builds_npm11

## `vp pm approve-builds`

no args -> npm approve-scripts --allow-scripts-pending (lists pending)

```
No packages with unreviewed install scripts.
```

## `vp pm approve-builds esbuild`

-> npm approve-scripts esbuild (advisory note)

**Exit code:** 1

```
note: npm's allowScripts policy is advisory in npm 11.x: install scripts still run; npm only warns about unreviewed packages at install time. npm 12 enforces the policy.
npm error code ENOMATCH
npm error No installed packages match: esbuild
npm error A complete log of this run can be found in: <home>/.npm/_logs/<timestamp>-debug-0.log
```

## `vp pm approve-builds !core-js`

deny-only -> npm deny-scripts core-js (advisory note)

**Exit code:** 1

```
note: npm's allowScripts policy is advisory in npm 11.x: install scripts still run; npm only warns about unreviewed packages at install time. npm 12 enforces the policy.
npm error code ENOMATCH
npm error No installed packages match: core-js
npm error A complete log of this run can be found in: <home>/.npm/_logs/<timestamp>-debug-0.log
```

## `vp pm approve-builds esbuild !core-js`

mixed approve+deny -> rejected, exit non-zero

**Exit code:** 1

```
npm manages approvals and denials separately. Run them as two invocations, e.g. `vp pm approve-builds <approve-pkg>...` then `vp pm approve-builds !<deny-pkg>...`.
```

## `vp pm approve-builds -- esbuild`

positional via -- on the pending path -> rejected, exit non-zero

**Exit code:** 1

```
Pass package names as positionals (`vp pm approve-builds <pkg>...`), not after `--`.
```

## `vp pm approve-builds --all`

-> npm approve-scripts --all (advisory note)

```
note: npm's allowScripts policy is advisory in npm 11.x: install scripts still run; npm only warns about unreviewed packages at install time. npm 12 enforces the policy.
No packages with unreviewed install scripts.
```
