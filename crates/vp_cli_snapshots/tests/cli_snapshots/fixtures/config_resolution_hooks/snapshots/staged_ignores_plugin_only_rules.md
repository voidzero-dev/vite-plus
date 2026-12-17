# staged_ignores_plugin_only_rules

## `vp staged`

Report missing rules when only a plugin supplies them.

**Exit code:** 1

```
VITE+ - The Unified Toolchain for the Web

error: No "staged" config found in vite.config.ts. Please add a staged config:

  // vite.config.ts
  export default defineConfig({
    staged: { '*': 'vp check --fix' },
  });
```
