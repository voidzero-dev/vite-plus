# create_subdirectory_existing_hooks

## `cd repo && git init --quiet`


## `vpt write-file repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x repo/.git/hooks/pre-commit`


## `cd repo && vp create @your-org:app --no-interactive --no-agent --no-editor --directory web`

hook setup is skipped in a subdirectory of the repository

```
▲ Subdirectory project detected — skipping git hooks setup. Configure hooks at the repository root.
◇ Scaffolded web
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: cd web && vp run
```

## `cd repo && git config --local --get core.hooksPath`

the prepare script does not redirect Git hooks

**Exit code:** 1

```
```

## `cd repo && git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```

## `vpt grep-file repo/web/package.json 'vp config --no-hooks'`

the prepare script of the template no longer sets up hooks

```
repo/web/package.json: found "vp config --no-hooks"
```

## `vpt rm -r repo/web/node_modules`


## `cd repo/web && vp install --silent`

another install runs the prepare script

```
```

## `cd repo && git hook run pre-commit`

the original pre-commit hook still runs after another install

```
original pre-commit hook
```

## `cd repo && vp create @your-org:app --no-interactive --no-agent --no-editor --directory nested --git`

a project with its own repository gets the hooks

```
◇ Scaffolded nested
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Git (optional): git -C nested add -A && git -C nested commit -m "chore: initial commit"
→ Next: cd nested && vp run
```

## `cd repo/nested && git config --local --get core.hooksPath`

the new repository runs the Vite+ hooks

```
.vite-hooks/_
```

## `vpt grep-file repo/nested/package.json '"prepare": "vp config"'`

the prepare script of the template is unchanged

```
repo/nested/package.json: found "\"prepare\": \"vp config\""
```
