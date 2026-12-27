# create_transition_approve_builds_pnpm11

`vp create --transition --approve-builds` approves the gated build script of a
dependency that the generator adds to the target package.

## `vpt write-file .gitignore 'node_modules
'`


## `git init -q`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `vp create ./generators/add-build-dep --transition --no-interactive --approve-builds`

the generator adds build-dep; --approve-builds runs its postinstall script

```
◇ Re-applying ./generators/add-build-dep to .
● Running: node <workspace>/generators/add-build-dep/bin/index.mjs --skip-requests --mode transition
◇ 1 file changed
  M package.json
◇ Re-applied ./generators/add-build-dep to .
✓ Dependencies installed in <duration>
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `vpt print-file build-dep-built.txt`

the postinstall script ran

```
built
```

## `vpt print-file pnpm-workspace.yaml`

approval recorded under allowBuilds

```
allowBuilds:
  build-dep: true
```

## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm 'apply add-build-dep'`


## `vp create ./generators/add-build-dep --transition --no-interactive`

pnpm-workspace.yaml now holds only settings: a second run still updates the root package

```
◇ Re-applying ./generators/add-build-dep to .
● Running: node <workspace>/generators/add-build-dep/bin/index.mjs --skip-requests --mode transition
◇ No changes: . matches ./generators/add-build-dep
● A transition re-applies the files that produce() returns. Files that only setup() returns stay as they are.
```

## `vp create ./generators/add-missing-workspace-dep --transition --no-interactive`

a failed install exits with 1 and keeps the changes

**Exit code:** 1

```
◇ Re-applying ./generators/add-missing-workspace-dep to .
● Running: node <workspace>/generators/add-missing-workspace-dep/bin/index.mjs --skip-requests --mode transition
◇ 1 file changed
  M package.json
●  ERR_PNPM_WORKSPACE_PKG_NOT_FOUND  In : "@acme/ui@workspace:*" is in the dependencies but no package named "@acme/ui" is present in the workspace

  This error happened while installing a direct dependency of <workspace>

  Packages found in the workspace: create-approve-builds-pnpm11

■
● You may need to run "vp install" manually in <workspace>
◇ Re-applied ./generators/add-missing-workspace-dep to .
✗ Dependencies were not installed (exit code 1)
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `git status --short`

```
 M package.json
```
