# create_transition_installed_monorepo

At the root of a pnpm workspace, the package picker selects the target before
the generator lookup, so the transition runs the copy that the target installs.
The root installs `@acme/generator@1.0.0`, and `packages/web` installs
`@acme/generator@2.0.0` and `@acme/web-generator`. The workspace also lists
`.`, and the picker shows the root package once.

## `vpt mkdir -p node_modules/@acme`


## `vpt mkdir -p packages/web/node_modules/@acme`


## `vpt cp -r generators/acme-generator-1 node_modules/@acme/generator`


## `vpt cp -r generators/acme-generator-2 packages/web/node_modules/@acme/generator`


## `vpt cp -r generators/acme-web-generator packages/web/node_modules/@acme/web-generator`


## `vpt write-file .gitignore 'node_modules
'`


## `git init -q`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `vp create @acme/generator --transition`

pick packages/web: the transition runs the 2.0.0 copy of packages/web

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

› Which package do you want to update?
  › packages/web: web
    .
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Which package do you want to update?
  packages/web

◇ Re-applying @acme/generator@2.0.0 to packages/web
● Running: node <workspace>/packages/web/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
◇ 1 file changed
  A packages/web/generated-by.txt
› Keep these changes?
  › Yes
    Show the diff
    No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Which package do you want to update?
  packages/web

◇ Re-applying @acme/generator@2.0.0 to packages/web
● Running: node <workspace>/packages/web/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
◇ 1 file changed
  A packages/web/generated-by.txt
◇ Keep these changes?
  Yes

◇ Re-applied @acme/generator@2.0.0 to packages/web
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `vpt print-file packages/web/generated-by.txt`

```
@acme/generator@2.0.0
```

## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm 'apply @acme/generator'`


## `vp create @acme/web-generator --transition`

a generator that only packages/web installs resolves after the pick

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

› Which package do you want to update?
  › packages/web: web
    .
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Which package do you want to update?
  packages/web

◇ Re-applying @acme/web-generator@1.0.0 to packages/web
● Running: node <workspace>/packages/web/node_modules/@acme/web-generator/bin/index.mjs --skip-requests --mode transition
◇ 1 file changed
  M packages/web/generated-by.txt
› Keep these changes?
  › Yes
    Show the diff
    No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Which package do you want to update?
  packages/web

◇ Re-applying @acme/web-generator@1.0.0 to packages/web
● Running: node <workspace>/packages/web/node_modules/@acme/web-generator/bin/index.mjs --skip-requests --mode transition
◇ 1 file changed
  M packages/web/generated-by.txt
◇ Keep these changes?
  Yes

◇ Re-applied @acme/web-generator@1.0.0 to packages/web
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `vpt print-file packages/web/generated-by.txt`

```
@acme/web-generator@1.0.0
```
