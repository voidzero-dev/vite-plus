# migration_existing_git_hook_local_tool

The pre-commit hook that stays active runs the local `oxfmt`, so migration must keep that dependency and its config.

## `git init`


## `vpt write-file package.json '{
  "name": "existing-hook-local-tool",
  "private": true,
  "type": "module",
  "devDependencies": {
    "oxfmt": "latest",
    "vite": "^7.0.0"
  },
  "packageManager": "pnpm@12.11.2"
}
'`


## `vpt write-file .gitignore 'node_modules
'`


## `vpt write-file .oxfmtrc.json '{ "semi": false }
'`


## `vpt write-file index.js 'export const answer = 42
'`


## `vpt write-file .git/hooks/pre-commit '#'\!'/bin/sh
./node_modules/.bin/oxfmt --check index.js
'`


## `vpt chmod +x .git/hooks/pre-commit`


## `vp install --ignore-scripts`


## `git hook run pre-commit`

the hook passes before the migration

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```

## `vp migrate --no-interactive --no-agent --no-editor`


## `vpt print-file package.json`

the migrated project keeps `oxfmt`

```
{
  "name": "existing-hook-local-tool",
  "private": true,
  "type": "module",
  "devDependencies": {
    "oxfmt": "latest",
    "vite": "catalog:",
    "vite-plus": "catalog:"
  },
  "packageManager": "pnpm@12.11.2"
}
```

## `vpt stat-file .oxfmtrc.json --assert file`

and the config that the hook reads

```
.oxfmtrc.json: file
```

## `vpt rm -rf node_modules`


## `vp install --ignore-scripts`


## `git hook run pre-commit`

after the migration and a clean install, the hook still finds its tool

```
Checking formatting...

All matched files use the correct format.
Finished in <duration> on 1 files using <n> threads.
```
