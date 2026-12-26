# create_keep_existing_refused_hooks

## `vpt write-file yaml-repo/.lintstagedrc.yaml ''\''*.py'\'': ruff check
'`


## `cd yaml-repo && git init --quiet`


## `cd yaml-repo && git add -A`


## `cd yaml-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `vpt write-file yaml-repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x yaml-repo/.git/hooks/pre-commit`


## `cd yaml-repo && vp create @your-org:app --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

the hook setup refuses the existing lint-staged config

```
● Using package name: yaml-repo
▲ Unsupported lint-staged config format — skipping git hooks setup. Please configure git hooks manually.
◇ Scaffolded .
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: vp run
```

## `cd yaml-repo && git config --local --get core.hooksPath`

the prepare script does not redirect Git hooks

**Exit code:** 1

```
```

## `cd yaml-repo && git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```
