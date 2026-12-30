# command_init_inline_config_script

An init command in a task script merges its config into vite.config.ts like a direct call.

## `vp run lint:init`

```
$ vp lint --init ⊘ cache disabled
Added 'lint' to 'vite.config.ts'.
```

## `vpt print-file vite.config.ts`

```
import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    options: { typeAware: true, typeCheck: true },
  },
});
```

## `vpt stat-file .oxlintrc.json --assert missing`

check .oxlintrc.json is removed

```
.oxlintrc.json: missing
```
