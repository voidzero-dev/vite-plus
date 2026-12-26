# create_keep_existing_skipped_hook

## `vpt write-file hook-repo/lint-staged.config.mjs 'export default {};
'`


## `cd hook-repo && git init --quiet`


## `cd hook-repo && git add -A`


## `cd hook-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `vpt write-file hook-repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x hook-repo/.git/hooks/pre-commit`


## `cd hook-repo && vp create @your-org:app --no-interactive --no-agent --no-editor --directory . --keep-existing --hooks`

```
● Using package name: hook-repo
▲ Unsupported lint-staged config format — skipping git hooks setup. Please configure git hooks manually.
◇ Scaffolded .
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: vp run
```

## `cd hook-repo && git config --local --get core.hooksPath`

the prepare script does not redirect Git hooks

**Exit code:** 1

```
```

## `cd hook-repo && git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```
