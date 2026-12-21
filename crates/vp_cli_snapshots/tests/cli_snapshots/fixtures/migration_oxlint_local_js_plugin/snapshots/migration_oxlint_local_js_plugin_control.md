# migration_oxlint_local_js_plugin_control

## `vpt write-file .oxlintrc.json '{"rules":{"local/no-foo":"error","no-debugger":"error"}}'`


## `vp migrate --no-interactive --no-agent --no-editor --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
• 2 config updates applied
```

## `vpt print-file vite.config.ts`

Without a local plugin, the unknown local/no-foo rule is stripped while no-debugger stays

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    rules: {
      "no-debugger": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
});
```

## `vp lint --threads=1 src/index.js`

No violation is reported when no local plugin is configured

```
Found 0 warnings and 0 errors.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
