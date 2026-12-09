# create_transition_installed_review

Without a name, interactive mode lists the installed Bingo generators. After the
generator runs, the review prompt shows the diff, and the restore choice puts
back the previous files.

## `vpt mkdir -p node_modules/@acme`


## `vpt cp -r generators/acme-generator node_modules/@acme/generator`


## `vpt cp -r generators/acme-ts-generator node_modules/@acme/ts-generator`


## `vpt cp -r generators/create-acme-lib node_modules/create-acme-lib`


## `vpt write-file .gitignore 'node_modules
'`


## `git init -q`


## `git config core.autocrlf false`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `vp create --transition`

pick @acme/generator, show the diff, then restore the previous files

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

› Which generator do you want to re-apply?
  › @acme/generator: Acme project conventions
    @acme/ts-generator
    create-acme-lib
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Which generator do you want to re-apply?
  @acme/generator

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
› Keep these changes?
  › Yes
    Show the diff
    No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `select:select:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Which generator do you want to re-apply?
  @acme/generator

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
› Keep these changes?
    Yes
  › Show the diff
    No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

◇ Which generator do you want to re-apply?
  @acme/generator

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

diff --git a/tsconfig.json b/tsconfig.json
index 8ad9c98..aee0ec9 100644
--- a/tsconfig.json
 b/tsconfig.json
@@ -1,5 +1,5 @@
 {
   "compilerOptions": {
-    "strict": false
    "strict": true
   }
 }
› Keep these changes?
  › Yes
    Show the diff
    No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `select:select:1`

```
VITE+ - The Unified Toolchain for the Web

◇ Which generator do you want to re-apply?
  @acme/generator

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

diff --git a/tsconfig.json b/tsconfig.json
index 8ad9c98..aee0ec9 100644
--- a/tsconfig.json
 b/tsconfig.json
@@ -1,5 +1,5 @@
 {
   "compilerOptions": {
-    "strict": false
    "strict": true
   }
 }
› Keep these changes?
    Yes
  › Show the diff
    No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `down`

**→ expect-milestone:** `select:select:2`

```
VITE+ - The Unified Toolchain for the Web

◇ Which generator do you want to re-apply?
  @acme/generator

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

diff --git a/tsconfig.json b/tsconfig.json
index 8ad9c98..aee0ec9 100644
--- a/tsconfig.json
 b/tsconfig.json
@@ -1,5 +1,5 @@
 {
   "compilerOptions": {
-    "strict": false
    "strict": true
   }
 }
› Keep these changes?
    Yes
    Show the diff
  › No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Which generator do you want to re-apply?
  @acme/generator

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

diff --git a/tsconfig.json b/tsconfig.json
index 8ad9c98..aee0ec9 100644
--- a/tsconfig.json
 b/tsconfig.json
@@ -1,5 +1,5 @@
 {
   "compilerOptions": {
-    "strict": false
    "strict": true
   }
 }
◇ Keep these changes?
  No, restore the previous files

◇ Restored the previous files in .
```

## `git status --short`

the restore leaves no changes

```
```

## `vpt print-file tsconfig.json`

```
{
  "compilerOptions": {
    "strict": false
  }
}
```
