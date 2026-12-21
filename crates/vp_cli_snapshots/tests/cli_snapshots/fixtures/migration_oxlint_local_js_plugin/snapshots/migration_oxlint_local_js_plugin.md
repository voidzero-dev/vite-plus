# migration_oxlint_local_js_plugin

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

Local plugin path and its rule namespace are kept in vite.config.ts

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [
      "./lint/local-plugin.mjs",
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
    rules: {
      "local/no-foo": "error",
      "no-debugger": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
```

## `vp lint --threads=1 src/index.js`

The migrated local plugin rule reports the violation

**Exit code:** 1

```

  × local(no-foo): Do not name things "foo".
   ╭─[src/index.js:1:14]
 1 │ export const foo = 1;
   ·              ───
   ╰────

Found 0 warnings and 1 error.
Finished in <duration> on 1 file with <n> rules using <n> threads.
```
