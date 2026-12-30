# create_monorepo_package_existing_hooks

## `vpt write-file monorepo/package.json '{ "name": "monorepo", "private": true, "packageManager": "pnpm@12.11.2", "devDependencies": { "vite-plus": "latest" } }
'`


## `vpt write-file monorepo/pnpm-workspace.yaml 'packages:
  - packages/*
'`


## `cd monorepo && git init --quiet`


## `vpt write-file monorepo/.git/hooks/pre-commit '#'\!'/bin/sh
echo original pre-commit hook
'`


## `vpt chmod +x monorepo/.git/hooks/pre-commit`


## `cd monorepo && vp create @your-org:app --no-interactive --no-agent --no-editor --directory packages/app`

the install at the workspace root runs the prepare script of the new package

```
◇ Scaffolded packages/app
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Next: cd packages/app && vp run
```

## `cd monorepo && git config --local --get core.hooksPath`

the prepare script does not redirect Git hooks

**Exit code:** 1

```
```

## `cd monorepo && git hook run pre-commit`

the original pre-commit hook still runs

```
original pre-commit hook
```

## `vpt grep-file monorepo/packages/app/package.json 'vp config --no-hooks'`

the prepare script of the template no longer sets up hooks

```
monorepo/packages/app/package.json: found "vp config --no-hooks"
```
