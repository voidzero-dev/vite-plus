# create_transition_installed_generator

Re-applies generators that the project installs from npm. The packages under
`generators/` stand in for published Bingo generators: the setup steps copy
them into `node_modules`, and each bin writes files. The project's package.json
names the repository of `@acme/template`.

## `vpt mkdir -p node_modules/@acme`


## `vpt cp -r generators/acme-generator node_modules/@acme/generator`


## `vpt cp -r generators/acme-multi-bin-generator node_modules/@acme/multi-bin-generator`


## `vpt cp -r generators/acme-rogue-generator node_modules/@acme/rogue-generator`


## `vpt cp -r generators/acme-template node_modules/@acme/template`


## `vpt cp -r generators/acme-ts-generator node_modules/@acme/ts-generator`


## `vpt cp -r generators/create-acme-lib node_modules/create-acme-lib`


## `vpt cp -r generators/left-pad node_modules/left-pad`


## `vpt write-file .gitignore 'node_modules
.env.local
packages/nested/
'`


## `vpt write-file .env.local 'SECRET=1
'`


## `vpt write-file packages/nested/package.json '{ "name": "nested" }
'`


## `git init -q packages/nested`


## `git init -q`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `git tag v1`


## `vp create @acme/generator --transition --no-interactive`

a package name runs the installed generator at its installed version

```
◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=0
◇ 1 file changed
  M tsconfig.json
◇ Re-applied @acme/generator@1.2.3 to .
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `git status --short`

```
 M tsconfig.json
```

## `vpt print-file tsconfig.json`

```
{
  "compilerOptions": {
    "strict": true
  }
}
```

## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm 'apply @acme/generator'`


## `vp create @acme/generator --transition --no-interactive`

the project is up to date after the first run

```
◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=0
◇ No changes: . matches @acme/generator@1.2.3
● A transition re-applies the files that produce() returns. Files that only setup() returns stay as they are.
```

## `vp create acme-lib --transition --no-interactive`

a short name finds the installed create- package

```
◇ Re-applying create-acme-lib@1.0.0 to .
● Running: node <workspace>/node_modules/create-acme-lib/bin/index.mjs --skip-requests --mode transition
create-acme-lib --skip-requests --mode transition
◇ 1 file changed
  A src/lib.ts
◇ Re-applied create-acme-lib@1.0.0 to .
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `git status --short`

```
?? src/
```

## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm 'apply create-acme-lib'`


## `vp create --transition --no-interactive`

non-interactive mode needs a name and lists the Bingo generators that package.json depends on, without the ones with a TypeScript bin

**Exit code:** 1

```
■ A template name is required with --transition in non-interactive mode
● Generators that support --transition: @acme/generator, @acme/rogue-generator, @acme/template, create-acme-lib
● You can also pass a path: vp create ./tools/my-generator --transition
No files changed
```

## `vp create @acme/missing --transition --no-interactive`

a package that is not installed fails with an install hint

**Exit code:** 1

```
■ Found no generator named @acme/missing
● Generators that support --transition: @acme/generator, @acme/rogue-generator, @acme/template, create-acme-lib
● To run a generator from npm, install it first: vp add -D @acme/missing
● Or pass its path: vp create ./path/to/generator --transition
No files changed
```

## `vp create @acme/generator@2.0.0 --transition --no-interactive`

a versioned name fails: the transition runs the installed version

**Exit code:** 1

```
■ --transition runs the installed version of @acme/generator
● Install that version with vp add -D @acme/generator@2.0.0, then run vp create @acme/generator --transition
No files changed
```

## `vp create @acme:base --transition --no-interactive`

an org template name fails with a hint to pass its package

**Exit code:** 1

```
■ --transition does not resolve org template @acme:base
● Pass the npm package that the template runs, if it is installed: vp create @scope/generator --transition
No files changed
```

## `vp create left-pad --transition --no-interactive`

an installed package without a bingo dependency is not a generator

**Exit code:** 1

```
■ left-pad is not a Bingo generator
● A generator is a package that depends on bingo and has a bin entry, such as one from vp create vite:generator.
No files changed
```

## `vp create @acme/ts-generator --transition --no-interactive`

a TypeScript bin under node_modules fails before it runs

**Exit code:** 1

```
■ @acme/ts-generator@1.0.0 has a TypeScript bin in node_modules
● Node.js does not strip types from files under node_modules, so it cannot run this bin.
● Publish the generator with a JavaScript bin, for example one built with vp pack.
No files changed
```

## `vp create @acme/multi-bin-generator --transition --no-interactive`

an installed generator with several bins and none named after the package fails with a version hint

**Exit code:** 1

```
■ Cannot choose a bin of @acme/multi-bin-generator@0.0.11
● The package has several bin entries (acme-setup, acme-migrate), and none has the package name, so vp create cannot tell which one runs the generator.
● Update the dependency to a version that supports --transition, or ask the package maintainer to add a bin with the package name.
No files changed
```

## `vp create @acme/template --transition --no-interactive`

a generator from the project's own repository fails before it runs: Bingo's CLI would delete every file

**Exit code:** 1

```
■ . is in the repository of @acme/template@1.0.0
● Both package.json files name the repository acme/acme-app. Bingo's CLI then deletes every file in . except .git, ignored files included, and amends HEAD.
● --transition re-applies an installed generator only to projects from other repositories.
No files changed
```

## `vp create @acme/generator --transition --no-interactive --directory packages/nested`

a target in another git repository fails: the snapshots cannot cover it

**Exit code:** 1

```
■ packages/nested is in another git repository
● --transition records and restores the files of the git repository at <workspace>. It does not update a submodule, a nested repository, or a directory behind a link.
No files changed
```

## `vp create @acme/rogue-generator --transition --no-interactive -- --remote`

Bingo's --remote is reserved: it amends HEAD and pushes

**Exit code:** 1

```
■ --remote is reserved after -- with --transition
● Bingo's --remote amends HEAD and pushes it. --transition does not let a generator commit or push.
No files changed
```

## `git status --short`

the failed runs changed no files

```
```

## `git tag --list`

and kept the tags

```
v1
```

## `vp create @acme/rogue-generator --transition --no-interactive -- --fail`

a generator that fails after it writes files: non-interactive mode restores the previous files

**Exit code:** 1

```
◇ Re-applying @acme/rogue-generator@1.0.0 to .
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --fail --skip-requests --mode transition
rogue-generator: could not finish the template
■ The generator exited with code 1
● If the generator reports Unknown option '--mode', it predates --transition. Update it as described in https://viteplus.dev/guide/create#re-apply-a-generator
◇ 1 file changed
  A src/partial.ts
◇ Restored the previous files in .
Transition failed
```

## `git status --short`

the restore leaves no changes

```
```

## `vp create @acme/rogue-generator --transition --no-interactive -- --unignore --fail`

the generator un-ignores an existing .env.local, then fails: the restore leaves the file alone

**Exit code:** 1

```
◇ Re-applying @acme/rogue-generator@1.0.0 to .
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --unignore --fail --skip-requests --mode transition
rogue-generator: could not finish the template
■ The generator exited with code 1
● If the generator reports Unknown option '--mode', it predates --transition. Update it as described in https://viteplus.dev/guide/create#re-apply-a-generator
◇ 2 files changed (1 added, 1 modified)
  M .gitignore
  A src/partial.ts
◇ Restored the previous files in .
Transition failed
```

## `vpt print-file .env.local`

```
SECRET=1
```

## `git status --short`

```
```

## `vp create @acme/rogue-generator --transition --no-interactive -- --stage --fail`

the generator stages its files, then fails: the restore also puts back the index

**Exit code:** 1

```
◇ Re-applying @acme/rogue-generator@1.0.0 to .
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --stage --fail --skip-requests --mode transition
rogue-generator: could not finish the template
■ The generator exited with code 1
● If the generator reports Unknown option '--mode', it predates --transition. Update it as described in https://viteplus.dev/guide/create#re-apply-a-generator
◇ 1 file changed
  A src/partial.ts
◇ Restored the previous files in .
Transition failed
```

## `git status --short`

```
```

## `vp create @acme/rogue-generator --transition --no-interactive -- --move-head`

the generator moves HEAD: non-interactive mode restores the previous files and names the commit to reset to

**Exit code:** 1

```
◇ Re-applying @acme/rogue-generator@1.0.0 to .
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --move-head --skip-requests --mode transition
■ The generator changed the git HEAD
● Run git reset --soft <commit> to move HEAD back to the commit before the run.
◇ 1 file changed
  A moved.txt
◇ Restored the previous files in .
Transition failed
```

## `git status --short`

```
```

## `git rev-list --count HEAD`

HEAD stays on the generator's commit

```
4
```

## `vp create @acme/rogue-generator --transition --no-interactive --directory packages/app -- --outside`

a warning lists the changes outside the target package

```
◇ Re-applying @acme/rogue-generator@1.0.0 to packages/app
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --outside --skip-requests --mode transition
◇ 2 files changed (2 added)
  A .editorconfig
  A packages/app/tsconfig.json
▲ The generator changed files outside packages/app:
  A .editorconfig
◇ Re-applied @acme/rogue-generator@1.0.0 to packages/app
→ Review: git status --short && git diff
→ Undo: git stash --include-untracked
```

## `git status --short`

```
?? .editorconfig
?? packages/app/tsconfig.json
```
