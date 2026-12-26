# create_keep_existing_hook_tool

## `vpt write-file install-repo/.pre-commit-config.yaml 'repos: []
'`


## `cd install-repo && git init --quiet`


## `vpt write-file install-repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x install-repo/.git/hooks/pre-commit`


## `cd install-repo && vp create @your-org:app --no-interactive --no-agent --no-editor --hooks --directory . --keep-existing`

hook setup is skipped because of the pre-commit config file

```
● Using package name: install-repo
▲ Detected pre-commit (.pre-commit-config.yaml) — skipping git hooks setup. Please configure git hooks manually, see https://viteplus.dev/guide/migrate#git-hook-tools
◇ Scaffolded .
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: vp run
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
