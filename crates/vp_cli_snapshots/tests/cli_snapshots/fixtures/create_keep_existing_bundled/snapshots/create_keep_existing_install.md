# create_keep_existing_install

## `vpt write-file install-repo/.gitignore '.vscode/*
'`


## `vpt write-file install-repo/.vscode/settings.json '{ "editor.fontSize": 18 }
'`


## `cd install-repo && git init --quiet`


## `cd install-repo && git add -A`


## `cd install-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `vpt write-file install-repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x install-repo/.git/hooks/pre-commit`


## `cd install-repo && git check-ignore .vscode/settings.json`

the existing VS Code settings are ignored before the scaffold

```
.vscode/settings.json
```

## `cd install-repo && vp create @your-org:app --no-interactive --no-agent --no-editor --directory . --keep-existing`

the install runs the template's prepare script

```
● Using package name: install-repo
● Skipped Git hooks setup in the existing repository. Pass --hooks to set them up
● Added 3 template patterns to .gitignore
◇ Scaffolded .
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: vp run
```

## `cd install-repo && git check-ignore .vscode/settings.json`

the template ignore rules keep the existing VS Code settings ignored

```
.vscode/settings.json
```

## `cd install-repo && git config --local --get core.hooksPath`

the prepare script does not redirect Git hooks

**Exit code:** 1

```
```

## `cd install-repo && git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```

## `vpt grep-file install-repo/package.json 'vp config --no-hooks'`

the prepare script of the template no longer sets up hooks

```
install-repo/package.json: found "vp config --no-hooks"
```

## `vpt rm -r install-repo/node_modules`


## `cd install-repo && vp install --silent`

another install runs the prepare script

```
```

## `cd install-repo && git hook run pre-commit`

the original pre-commit hook still runs after another install

```
original pre-commit hook
```
