# create_replaced_package_by_target

Vite+ sets up the package that the first template argument names.

## `vp create starter --no-interactive --no-agent --no-editor --no-hooks -- web`

```
◇ Generating project…
● Running: node <workspace>/starter-template/index.mjs web
◇ Monorepo integration...
● Formatting code...
● Code formatted
◇ Scaffolded packages/web
• Node <version>  pnpm <version>
→ Next: cd packages/web && vp run
```

## `vpt grep-file packages/web/package.json 'vp build'`

```
packages/web/package.json: found "vp build"
```

## `vpt grep-file packages/ui/package.json 'vite build'`

the migration does not change the sibling

```
packages/ui/package.json: found "vite build"
```
