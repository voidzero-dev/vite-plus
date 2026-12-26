# create_org_shared_config

The Vite config of the template spreads the config of a package. `vp create` can read the package only after the install, so it decides on the default blocks and the hook then.

## `vp create @your-org:keys --no-interactive --no-agent --no-editor --git --package-manager pnpm --directory keys`

The package sets `lint`, `fmt`, and `staged`, so the project needs no default blocks and no warning.

```
◇ Scaffolded keys
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Git (optional): git -C keys add -A && git -C keys commit -m "chore: initial commit"
→ Next: cd keys && vp run
```

## `vpt print-file keys/vite.config.ts`

```
import shared from "@app/config"
import { defineConfig } from "vite-plus"

export default defineConfig(() => ({ ...shared(), server: { port: 3000 } }))
```

## `vpt stat-file keys/.vite-hooks/pre-commit --assert file`

```
keys/.vite-hooks/pre-commit: file
```

## `vp create @your-org:base --no-interactive --no-agent --no-editor --git --package-manager pnpm --directory base`

The package sets no such key, so the project gets the default blocks.

```
◇ Scaffolded base
• Node <version>  pnpm <version>
✓ Dependencies installed in <duration>
→ Git (optional): git -C base add -A && git -C base commit -m "chore: initial commit"
→ Next: cd base && vp run
```

## `vpt print-file base/vite.config.ts`

```
import shared from "@app/config";
import { defineConfig } from "vite-plus";

export default defineConfig(() => ({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {},
  lint: {
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error",
    },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    options: { typeAware: true, typeCheck: true },
  },
  ...shared(),
  server: { port: 3000 },
}));
```

## `vpt stat-file base/.vite-hooks/pre-commit --assert file`

```
base/.vite-hooks/pre-commit: file
```
