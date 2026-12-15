# create_transition_installed_pager

`Show the diff` runs the pager from the git configuration. After the pager
exits, the review prompt returns.

## `vpt mkdir -p node_modules/@acme`


## `vpt cp -r generators/acme-generator node_modules/@acme/generator`


## `vpt write-file .gitignore 'node_modules
'`


## `git init -q`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `vp create @acme/generator --transition`

show the diff through the pager, then restore the previous files

**→ expect-milestone:** `select:select:0`

```
VITE+ - The Unified Toolchain for the Web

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

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

pager: diff --git a/tsconfig.json b/tsconfig.json
pager: index 8ad9c98..aee0ec9 100644
pager: --- a/tsconfig.json
pager: +++ b/tsconfig.json
pager: @@ -1,5 +1,5 @@
pager:  {
pager:    "compilerOptions": {
pager: -    "strict": false
pager: +    "strict": true
pager:    }
pager:  }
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

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

pager: diff --git a/tsconfig.json b/tsconfig.json
pager: index 8ad9c98..aee0ec9 100644
pager: --- a/tsconfig.json
pager: +++ b/tsconfig.json
pager: @@ -1,5 +1,5 @@
pager:  {
pager:    "compilerOptions": {
pager: -    "strict": false
pager: +    "strict": true
pager:    }
pager:  }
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

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

pager: diff --git a/tsconfig.json b/tsconfig.json
pager: index 8ad9c98..aee0ec9 100644
pager: --- a/tsconfig.json
pager: +++ b/tsconfig.json
pager: @@ -1,5 +1,5 @@
pager:  {
pager:    "compilerOptions": {
pager: -    "strict": false
pager: +    "strict": true
pager:    }
pager:  }
› Keep these changes?
    Yes
    Show the diff
  › No, restore the previous files
  ↑/↓ navigate · Enter confirm
```

**← write-key:** `enter`

```
VITE+ - The Unified Toolchain for the Web

◇ Re-applying @acme/generator@1.2.3 to .
● Running: node <workspace>/node_modules/@acme/generator/bin/index.mjs --skip-requests --mode transition
@acme/generator --skip-requests --mode transition
VP_CREATE_INTERACTIVE=1
◇ 1 file changed
  M tsconfig.json
◇ Keep these changes?
  Show the diff

pager: diff --git a/tsconfig.json b/tsconfig.json
pager: index 8ad9c98..aee0ec9 100644
pager: --- a/tsconfig.json
pager: +++ b/tsconfig.json
pager: @@ -1,5 +1,5 @@
pager:  {
pager:    "compilerOptions": {
pager: -    "strict": false
pager: +    "strict": true
pager:    }
pager:  }
◇ Keep these changes?
  No, restore the previous files

◇ Restored the previous files in .
```

## `git status --short`

the restore leaves no changes

```
```
