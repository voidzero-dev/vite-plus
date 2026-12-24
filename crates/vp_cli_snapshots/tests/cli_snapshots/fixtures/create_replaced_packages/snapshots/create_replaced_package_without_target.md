# create_replaced_package_without_target

Without a target or a prompt, Vite+ sets up no package.

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks`

```
◇ Generating project…
● Running: node <workspace>/starter-template/index.mjs
▲ Skipped the Vite+ setup because the template created no new package and replaced packages/ui, packages/web.
  To set up a replaced package, pass its directory as the first template argument or use --interactive.
```

## `vpt grep-file packages/web/package.json 'vite build'`

```
packages/web/package.json: found "vite build"
```

## `vpt grep-file packages/ui/package.json 'vite build'`

```
packages/ui/package.json: found "vite build"
```
