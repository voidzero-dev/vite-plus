# migration_vitepress_1_pnpm_monorepo

## `vpt write-file package.json '{"name":"root","devDependencies":{"vite":"^8.0.0"},"packageManager":"pnpm@10.20.0"}'`


## `vpt write-file pnpm-workspace.yaml 'packages: [docs]
'`


## `vpt write-file docs/package.json '{"name":"docs","devDependencies":{"vitepress":"^1.6.4"}}'`


## `vp migrate --no-interactive`

VitePress 1 does not support Vite 8

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
```

## `vpt print-file pnpm-workspace.yaml`

VitePress 1 keeps Vite 5

```
packages: [ docs ]
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vite-plus: <version>
overrides:
  vite@*: 'catalog:'
  vitepress@1>vite: ^5.4.14
```

## `vp migrate --no-interactive`

a second run changes nothing

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
