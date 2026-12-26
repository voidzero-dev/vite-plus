# create_existing_repository_root_hooks

## `git init --quiet repo`


## `vpt write-file repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x repo/.git/hooks/pre-commit`


## `cd repo && vp create @your-org:app --no-interactive --no-agent --no-editor --no-hooks --directory .`


## `vpt grep-file repo/package.json 'vp config --no-hooks'`

the prepare script leaves the original pre-commit hook active

```
repo/package.json: found "vp config --no-hooks"
```

## `git init --quiet lefthook`


## `vpt write-file lefthook/lefthook.yml 'pre-commit:
'`


## `vpt write-file lefthook/.git/hooks/pre-commit '#'\!'/bin/sh
echo lefthook pre-commit hook
'`


## `vpt chmod +x lefthook/.git/hooks/pre-commit`


## `cd lefthook && vp create vp-test-hooks --no-interactive --no-agent --no-editor -- .`

`vp create` finds Lefthook and refuses the hook setup

```
● Using default package manager: pnpm
● pnpm@latest installing...
● pnpm@12.31.0 installed
◇ Generating project…
● Running: vp dlx -- create-vp-test-hooks .
 (100% downloaded)
↓

dependencies:
 create-vp-test-hooks 1.0.0

Done in <duration> using pnpm <version>
▲ Detected lefthook (lefthook.yml) — skipping git hooks setup. Please configure git hooks manually, see https://viteplus.dev/guide/migrate#git-hook-tools
● Formatting code...
● Code formatted
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt grep-file lefthook/package.json 'vp config --no-hooks'`

the prepare script leaves the Lefthook hook active

```
lefthook/package.json: found "vp config --no-hooks"
```
