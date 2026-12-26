# create_transition_existing_hooks

## `vpt write-file repo/package.json '{ "name": "repo", "private": true, "packageManager": "pnpm@12.11.2" }
'`


## `vpt write-file repo/pnpm-workspace.yaml 'packages:
  - packages/*
'`


## `vpt write-file repo/.gitignore 'node_modules
'`


## `vpt write-file repo/packages/web/package.json '{
  "name": "web",
  "private": true,
  "scripts": {
    "prepare": "vp config --no-hooks"
  }
}
'`


## `vpt mkdir -p repo/node_modules/@acme`


## `vpt cp -r generators/acme-hooks-generator repo/node_modules/@acme/hooks-generator`


## `git init --quiet repo`


## `vpt write-file repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x repo/.git/hooks/pre-commit`


## `cd repo && git add -A`


## `cd repo && git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit --no-verify -qm init`


## `cd repo && vp create @acme/hooks-generator --transition --no-interactive --directory packages/web`

the generator writes `vp config`, and the package keeps `vp config --no-hooks`

```
◇ Re-applying @acme/hooks-generator@1.0.0 to packages/web
● Running: node <workspace>/repo/node_modules/@acme/hooks-generator/bin/index.mjs --skip-requests --mode transition
◇ No changes: packages/web matches @acme/hooks-generator@1.0.0
● A transition re-applies the files that produce() returns. Files that only setup() returns stay as they are.
```

## `vpt grep-file repo/packages/web/package.json 'vp config --no-hooks'`

```
repo/packages/web/package.json: found "vp config --no-hooks"
```
