# create_monorepo_template_existing_hooks

## `git init --quiet repo`


## `vpt write-file repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x repo/.git/hooks/pre-commit`


## `cd repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory mono`

the install runs the prepare scripts of the root and of packages/ui

```
▲ Subdirectory project detected — skipping git hooks setup. Configure hooks at the repository root.
◇ Scaffolded mono
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: cd mono && vp run
```

## `cd repo && git config --local --get core.hooksPath`

the prepare scripts do not redirect Git hooks

**Exit code:** 1

```
```

## `cd repo && git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```

## `vpt grep-file repo/mono/packages/ui/package.json 'vp config --no-hooks'`

the prepare script of the workspace package no longer sets up hooks

```
repo/mono/packages/ui/package.json: found "vp config --no-hooks"
```

## `vpt write-file repo/kept/README.md '# Existing
'`


## `cd repo && VP_SKIP_INSTALL=1 vp create @your-org:workspace --no-interactive --no-agent --no-editor --keep-existing --directory kept`

a monorepo around existing files

```
● Skipped Git hooks setup in the existing repository. Pass --hooks to set them up
◇ Scaffolded kept
• Node <version>  pnpm <version>
→ Next: cd kept && vp run
```

## `vpt grep-file repo/kept/packages/ui/package.json 'vp config --no-hooks'`

the prepare script of the workspace package no longer sets up hooks

```
repo/kept/packages/ui/package.json: found "vp config --no-hooks"
```
