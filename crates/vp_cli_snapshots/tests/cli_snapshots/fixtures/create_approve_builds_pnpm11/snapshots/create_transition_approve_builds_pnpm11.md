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
