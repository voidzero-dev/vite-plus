# create_transition_installed_generator

Re-applies generators that the project installs from npm. The packages under
`generators/` stand in for published Bingo generators: the setup steps copy
them into `node_modules`, and each bin prints the arguments from `vp create`
and writes one file.

## `vpt mkdir -p node_modules/@acme`


## `vpt cp -r generators/acme-generator node_modules/@acme/generator`


## `vpt cp -r generators/acme-ts-generator node_modules/@acme/ts-generator`


## `vpt cp -r generators/create-acme-lib node_modules/create-acme-lib`


## `vpt cp -r generators/left-pad node_modules/left-pad`


## `vpt write-file .gitignore 'node_modules
'`


## `git init -q`


## `git config core.autocrlf false`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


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

non-interactive mode needs a name and lists the Bingo generators that package.json depends on

**Exit code:** 1

```
■ A template name is required with --transition in non-interactive mode
● Generators that support --transition: @acme/generator, @acme/ts-generator, create-acme-lib
● You can also pass a path: vp create ./tools/my-generator --transition
No files changed
```

## `vp create @acme/missing --transition --no-interactive`

a package that is not installed fails with an install hint

**Exit code:** 1

```
■ Found no generator named @acme/missing
● Generators that support --transition: @acme/generator, @acme/ts-generator, create-acme-lib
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

## `git status --short`

the failed runs changed no files

```
```
