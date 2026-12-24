# migration_vitepress_1_own_vue_plugin

## `vpt write-file package.json '{"name":"root","devDependencies":{"@vitejs/plugin-vue":"^5.2.1","vite":"^8.0.0","vitepress":"^1.6.4"},"packageManager":"npm@11.7.0"}'`


## `vp migrate --no-interactive`

npm cannot keep Vite 5 for VitePress 1 next to this plugin

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied
! Warnings:
  - VitePress 1 does not support Vite 8, and npm cannot keep Vite 5 for it next to `@vitejs/plugin-vue` 5. Upgrade `@vitejs/plugin-vue` to 6, then run `vp migrate` again.
```

## `vp migrate --no-interactive`

a second run changes nothing and warns again

```
VITE+ - The Unified Toolchain for the Web

▲ VitePress 1 does not support Vite 8, and npm cannot keep Vite 5 for it next to `@vitejs/plugin-vue` 5. Upgrade `@vitejs/plugin-vue` to 6, then run `vp migrate` again.
This project is already using Vite+! Happy coding!
```
