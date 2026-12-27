# create_cli_existing_hooks

## `git init --quiet repo`


## `vpt write-file repo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x repo/.git/hooks/pre-commit`


## `cd repo && vp create vp-test-hooks --no-interactive --no-agent --no-editor -- web`


## `cd repo && git config --local --get core.hooksPath`

the install by the CLI does not redirect Git hooks

**Exit code:** 1

```
```

## `vpt grep-file repo/web/package.json 'vp config --no-hooks'`

the prepare script of the new project no longer sets up hooks

```
repo/web/package.json: found "vp config --no-hooks"
```

## `vpt write-file repo/site/package.json '{ "name": "site", "private": true, "scripts": { "prepare": "vp config" }, "devDependencies": { "vite-plus": "latest" } }
'`


## `cd repo/site && vp create vp-test-hooks --no-interactive --no-agent --no-editor -- --add`


## `vpt print-file repo/site/package.json`

the existing project gets the new script and keeps its own prepare script

```
{
  "name": "site",
  "private": true,
  "scripts": {
    "prepare": "vp config",
    "e2e": "playwright test"
  },
  "devDependencies": {
    "vite-plus": "latest"
  },
  "devEngines": {
    "packageManager": {
      "name": "pnpm",
      "version": "<version>",
      "onFail": "download"
    }
  }
}
```

## `vpt write-file repo/docs/package.json '{ "name": "docs", "private": true, "scripts": { "prepare": "vp config" }, "devDependencies": { "vite-plus": "latest" } }
'`


## `cd repo && vp create vp-test-hooks --no-interactive --no-agent --no-editor -- --add docs`


## `vpt grep-file repo/docs/package.json '"prepare": "vp config"'`

the same for a project in another directory

```
repo/docs/package.json: found "\"prepare\": \"vp config\""
```
