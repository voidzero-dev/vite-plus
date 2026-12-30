# migration_merge_after_spread

A spread can also set `fmt` and `lint`. The merged blocks go after it, and the source files stay for a check.

## `vpt write-file shared.ts 'export const shared = { fmt: { semi: false }, lint: { rules: { '\''no-alert'\'': '\''warn'\'' } } };
'`


## `vpt write-file vite.config.ts 'import { shared } from '\''./shared.ts'\'';

export default {
  ...shared, // for all apps
  base: '\''/app/'\'',
};
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 3 config updates applied
! Warnings:
  - A spread in vite.config.ts can also set `lint`. Check that the `lint` block has the settings you need, then delete .oxlintrc.json if nothing else uses it.
  - A spread in vite.config.ts can also set `fmt`. Check that the `fmt` block has the settings you need, then delete .oxfmtrc.json if nothing else uses it.
  - Vitest v5: 1 review item

vite.config.ts
  5:1 REVIEW [dynamic-config] Review the effective function or promise config and its v4 defaults.
    Docs: https://viteplus.dev/guide/vitest-v5#resolve-migration-findings
```

## `vpt print-file vite.config.ts`

```
// vp migrate: merged .oxfmtrc.json.
// vp migrate: merged .oxlintrc.json (aba19784a1d2c46ab69279abb5cab90f).
import { shared } from './shared.ts';

export default {
  staged: {
    "*": "vp check --fix"
  },
  ...shared, // for all apps
  fmt: {
    "printWidth": 100,
    "tabWidth": 2,
    "semi": true,
    "singleQuote": true,
    "trailingComma": "es5"
  },
  lint: {
    "rules": {
      "no-unused-vars": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "vite-plus/vitest-matcher-types": "error"
    },
    "options": {
      "typeAware": true,
      "typeCheck": true
    },
    "jsPlugins": [
      {
        "name": "vite-plus",
        "specifier": "vite-plus/oxlint-plugin"
      }
    ]
  },
  base: '/app/',
}
```

## `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --input-type=module -e 'import config from '\''./vite.config.ts'\''; console.log(config.fmt.semi, config.lint.rules['\''no-alert'\''], config.base)'`

the merged settings apply, not the shared ones

```
true undefined /app/
```

## `vp migrate --full --no-interactive`

a later run keeps the files

```
VITE+ - The Unified Toolchain for the Web

▲ No package manager is declared in package.json; using pnpm for this migration without adding a pin. To declare it, add `"packageManager": "pnpm@<version>"` to package.json, or run `vp env pin pnpm@<version>` with the global `vp` CLI.
This project is already using Vite+! Happy coding!
```

## `vpt stat-file .oxlintrc.json --assert file`

```
.oxlintrc.json: file
```

## `vpt stat-file .oxfmtrc.json --assert file`

```
.oxfmtrc.json: file
```
