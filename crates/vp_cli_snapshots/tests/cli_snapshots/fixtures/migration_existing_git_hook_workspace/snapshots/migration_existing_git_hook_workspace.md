# migration_existing_git_hook_workspace

The pre-commit hook that stays active runs lint-staged in a workspace package. Its config is relative to that package, so migration must look for `checks.json` there, and keep `oxfmt` and its config in that package.

## `git init`


## `vpt write-file .git/hooks/pre-commit '#'\!'/bin/sh
pnpm --filter app exec lint-staged --config checks.json
'`


## `vpt chmod +x .git/hooks/pre-commit`


## `vp install --ignore-scripts`


## `git add packages/app/index.js`


## `git hook run pre-commit`

the hook passes before the migration

```
⚠ Skipping backup because there’s no initial commit yet. This might result in data loss.

⋯ Preparing lint-staged…
✔ Done preparing lint-staged!
⋯ Running tasks for staged files…
    *.js — 1 file
      ⋯ oxfmt --check

✔ oxfmt --check

✔ Done running tasks for staged files!
⋯ Staging changes from tasks…
✔ Done staging changes from tasks!
```

## `vp migrate --no-interactive --no-agent --no-editor`


## `vpt print-file packages/app/package.json`

the package keeps `oxfmt`

```
{
  "name": "app",
  "private": true,
  "type": "module",
  "devDependencies": {
    "lint-staged": "^17.0.0",
    "oxfmt": "latest",
    "vite-plus": "catalog:"
  }
}
```

## `vpt stat-file packages/app/.oxfmtrc.json --assert file`

and the config that the hook reads

```
packages/app/.oxfmtrc.json: file
```

## `vpt rm -rf node_modules packages/app/node_modules`


## `vp install --ignore-scripts`


## `git hook run pre-commit`

after the migration and a clean install, the same hook still passes

```
⚠ Skipping backup because there’s no initial commit yet. This might result in data loss.

⋯ Preparing lint-staged…
✔ Done preparing lint-staged!
⋯ Running tasks for staged files…
    *.js — 1 file
      ⋯ oxfmt --check

✔ oxfmt --check

✔ Done running tasks for staged files!
⋯ Staging changes from tasks…
✔ Done staging changes from tasks!
```
