# create_monorepo_tanstack_root_spread

## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vpt cp vite.config.ts config.before`


## `vp check --continue-on-error vite.config.ts`

The shared config enables single quotes and type checking.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 1 file (<duration>, <n> threads)
```

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks -- web @tanstack/react-start`


## `vp check --continue-on-error vite.config.ts`

Adding the app keeps the shared settings without duplicate properties.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 1 file (<duration>, <n> threads)
```

## `vpt cp config.before vite.config.ts`


## `vp migrate --full --no-interactive --no-agent --no-editor --no-hooks`


## `vp check --continue-on-error vite.config.ts`

Full migration from the original config also preserves the spread.

```
pass: All 1 file are correctly formatted (<duration>, <n> threads)
pass: Found no warnings, lint errors, or type errors in 1 file (<duration>, <n> threads)
```
