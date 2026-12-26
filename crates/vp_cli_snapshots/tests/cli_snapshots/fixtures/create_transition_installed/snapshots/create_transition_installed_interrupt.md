# create_transition_installed_interrupt

Ctrl-C while the generator runs stops the generator, and `vp create` restores
the previous files.

## `vpt mkdir -p node_modules/@acme`


## `vpt cp -r generators/acme-rogue-generator node_modules/@acme/rogue-generator`


## `vpt write-file .gitignore 'node_modules
'`


## `git init -q`


## `git add -A`


## `git -c user.name=vp -c user.email=vp@example.com -c commit.gpgsign=false commit -qm init`


## `vp create @acme/rogue-generator --transition --no-interactive -- --wait-interrupt`

**Exit code:** 1

**→ expect-milestone:** `ready`

```
◇ Re-applying @acme/rogue-generator@1.0.0 to .
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --wait-interrupt --skip-requests --mode transition
```

**← write-key:** `ctrl-c`

```
◇ Re-applying @acme/rogue-generator@1.0.0 to .
● Running: node <workspace>/node_modules/@acme/rogue-generator/bin/index.mjs --wait-interrupt --skip-requests --mode transition
■ The generator was interrupted
◇ 1 file changed
  M tsconfig.json
◇ Restored the previous files in .
Transition failed
```

## `git status --short`

no changes stay after the interrupt

```
```
