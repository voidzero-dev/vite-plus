# migration_vitepress_1_npm_hoisted_vite

Only VitePress 1 brings Vite 5, and npm installs it at the root.

## `vpt write-file package.json '{"name":"root","devDependencies":{"oxfmt":"^0.1.0","vitepress":"^1.6.4"},"packageManager":"npm@11.7.0"}'`


## `vpt write-file package-lock.json '{"lockfileVersion":3,"packages":{"":{"devDependencies":{"vitepress":"^1.6.4"}},"node_modules/vite":{"version":"5.4.21"},"node_modules/vitepress":{"version":"1.6.4","dependencies":{"vite":"^5.4.14"}}}}'`


## `vpt write-file node_modules/vite/package.json '{"name":"vite","version":"5.4.21"}'`


## `vp migrate --no-interactive`

the Vite 5 at the root does not stop the migration

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• 2 config updates applied
```

## `vpt print-file package.json`

VitePress 1 keeps Vite 5

```
{"name":"root","devDependencies":{"vitepress":"^1.6.4","vite-plus":"1.12.0"},"packageManager":"npm@11.7.0","overrides":{"vite":"npm:@voidzero-dev/vite-plus-core@<version>","vitepress":{"vite":"^5.4.14"}},"scripts":{"prepare":"(vp config || echo skipped)"}}
```
