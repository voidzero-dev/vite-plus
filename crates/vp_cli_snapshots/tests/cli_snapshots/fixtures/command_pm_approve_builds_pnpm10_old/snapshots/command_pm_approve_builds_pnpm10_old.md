# command_pm_approve_builds_pnpm10_old

## `vp pm approve-builds --all`

reject --all before execution on pnpm older than 10.32.0

**Exit code:** 1

```
pnpm < 10.32.0 does not support --all.
```

## `vp pm approve-builds esbuild`

pnpm 10 ignores package names, so vp rejects them

**Exit code:** 1

```
Approving or denying packages by name requires pnpm >= 11.0.0. Run `vp pm approve-builds` in a terminal to choose packages.
```

## `vp pm approve-builds !core-js`

the same applies to the !pkg deny syntax

**Exit code:** 1

```
Approving or denying packages by name requires pnpm >= 11.0.0. Run `vp pm approve-builds` in a terminal to choose packages.
```

## `vpt json-edit package.json packageManager pnpm@10.0.0`


## `vp pm approve-builds`

Before pnpm 10.1.0, the base command warns and skips execution.

```
warn: pnpm approve-builds requires pnpm >= 10.1.0. Skipping.
```
