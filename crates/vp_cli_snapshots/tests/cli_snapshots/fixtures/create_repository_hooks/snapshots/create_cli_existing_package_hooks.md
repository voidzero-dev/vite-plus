# create_cli_existing_package_hooks

## `vpt write-file repo/package.json '{ "name": "repo", "private": true, "packageManager": "pnpm@12.11.2", "devDependencies": { "vite-plus": "latest" } }
'`


## `vpt write-file repo/pnpm-workspace.yaml 'packages:
  - packages/*
  - packages/group/*
'`


## `vpt write-file repo/packages/group/docs/package.json '{ "name": "docs", "private": true, "scripts": { "prepare": "vp config" } }
'`


## `vpt write-file repo/packages/group/docs/.vite-hooks/pre-commit 'echo docs
'`


## `vpt write-file repo/packages/app/package.json '{ "name": "app", "private": true, "scripts": { "prepare": "vp config" } }
'`


## `git init --quiet repo`


## `cd repo && vp create vp-test-hooks --no-interactive --no-agent --no-editor -- --add group/docs`


## `vpt print-file repo/packages/group/docs/package.json`

the existing package gets the new script and keeps its own prepare script

```
{
  "name": "docs",
  "private": true,
  "scripts": {
    "prepare": "vp config",
    "e2e": "playwright test"
  }
}
```

## `cd repo && vp create vp-test-hooks --no-interactive --no-agent --no-editor -- app --overwrite`


## `vpt grep-file repo/packages/app/package.json 'vp config --no-hooks'`

the prepare script of a replaced package belongs to the template

```
repo/packages/app/package.json: found "vp config --no-hooks"
```
