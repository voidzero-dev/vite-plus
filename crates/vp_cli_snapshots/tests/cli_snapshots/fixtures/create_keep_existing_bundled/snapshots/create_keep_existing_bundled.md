# create_keep_existing_bundled

## `cd repo && git init --quiet`


## `cd repo && git add -A`


## `cd repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `vpt write-file repo/.git/info/exclude '.env.*
'`


## `vpt write-file repo/config/.env.example 'existing
'`


## `cd repo && vp create @your-org:workspace --no-interactive --no-agent --no-editor --directory . --keep-existing --git`

a bundled monorepo without .gitignore is scaffolded into an existing repository

```
● Using package name: repo
● Skipped Git hooks setup in the existing repository. Pass --hooks to set them up
● Kept existing files instead of the template versions: README.md
◇ Scaffolded .
• Node <version>  pnpm <version>
→ Next: vp run
```

## `vpt print-file repo/.gitignore`

the default ignore rules are added without git init

```
node_modules

# dotenv environment variable files
.env
.env.*
```

## `vpt write-file repo/.env 'SECRET=1
'`


## `vpt write-file repo/.env.example 'SECRET=
'`


## `vpt write-file repo/node_modules/demo/index.js 'export {};
'`


## `cd repo && git check-ignore .env .env.example config/.env.example node_modules/demo/index.js`

the new .gitignore keeps user files excluded and ignores generated dependencies

```
.env
.env.example
config/.env.example
node_modules/demo/index.js
```

## `cd prettier-repo && git init --quiet`


## `cd prettier-repo && git add -A`


## `cd prettier-repo && git -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit --quiet -m 'existing repository'`


## `cd prettier-repo && vp create @your-org:prettier-workspace --no-interactive --no-agent --no-editor --directory . --keep-existing`

a monorepo template with a Prettier package is refused

**Exit code:** 1

```
● Using package name: prettier-repo
● Skipped Git hooks setup in the existing repository. Pass --hooks to set them up
Scaffolding around existing files does not support templates that ship ESLint, Prettier, or tsup
```

## `cd prettier-repo && git status --porcelain --untracked-files=all`

the refused scaffold leaves the target untouched

```
```
