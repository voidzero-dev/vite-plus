# create_application_framework

In a terminal, `vite:application` shows the prompts of create-vite unless the command names a template.

## `vp create vite:application --directory selected --package-manager pnpm --no-git --no-hooks --no-agent --no-editor`


## `node print-framework.cjs selected/package.json`

the project uses the selected framework

```
vue-ts
```

## `vp create vite:application --directory named --package-manager pnpm --no-git --no-hooks --no-agent --no-editor -- --template react-ts`


## `node print-framework.cjs named/package.json`

`--template` needs no prompt

```
react-ts
```

## `vp create vite:application --directory canceled --package-manager pnpm --no-git --no-hooks --no-agent --no-editor`


## `vpt stat-file canceled --assert missing`

a cancel creates no project

```
canceled: missing
```

## `vpt write-file existing/LICENSE MIT`

```
```

## `vp create vite:application --directory existing --keep-existing --package-manager pnpm --no-git --no-hooks --no-agent --no-editor`


## `vpt list-dir existing`

a cancel keeps the existing files only

```
LICENSE
```
