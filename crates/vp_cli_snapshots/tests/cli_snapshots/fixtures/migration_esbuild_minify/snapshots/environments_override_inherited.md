# environments_override_inherited

A spread selects esbuild at the top level, and every environment overrides it.

## `vpt write-file vite.config.ts 'const shared = { build: { minify: '\''esbuild'\'' } };

export default {
  ...shared,
  environments: {
    client: { build: { minify: true } },
    ssr: { build: { minify: false } },
  },
};
'`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`

no environment uses esbuild, so the check does not warn

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
! Warnings:
  - Skipped the default lint config because other code in vite.config.ts, such as a spread, can also set it. If no code sets it, add `lint: {"options":{"typeAware":true,"typeCheck":true}}` to the config.
```
