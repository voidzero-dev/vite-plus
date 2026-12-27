# migration_prettier_after_spread

The converted options go after a spread that can also set `fmt`, and .oxfmtrc.json stays for a check.

## `vpt write-file vite.config.ts 'const shared = { fmt: { semi: false } };

export default {
  ...shared,
  base: '\''/app/'\'',
};
'`


## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

● Prettier configuration detected. Auto-migrating to Oxfmt...
◇ Migrated . to Vite+ <version>
• Node <version>  pnpm <version>
• 2 config updates applied
• Prettier migrated to Oxfmt
! Warnings:
  - A spread in vite.config.ts can also set `fmt`. Check that the `fmt` block has the settings you need, then delete .oxfmtrc.json if nothing else uses it.
```

## `vpt print-file vite.config.ts`

```
const shared = { fmt: { semi: false } };

export default {
  staged: {
    "*": "vp check --fix"
  },
  lint: {"rules":{"vite-plus/prefer-vite-plus-imports":"error","vite-plus/vitest-matcher-types":"error"},"jsPlugins":[{"name":"vite-plus","specifier":"vite-plus/oxlint-plugin"}],"options":{"typeAware":true,"typeCheck":true}},
  ...shared,
  fmt: {
    semi: true,
    singleQuote: true,
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: [],
  },
  base: '/app/',
}
```

## `vpt print-file .oxfmtrc.json`

```
{
  "semi": true,
  "singleQuote": true,
  "printWidth": 80,
  "sortPackageJson": false,
  "ignorePatterns": []
}
```

## `vpt stat-file .prettierrc.json --assert missing`

```
.prettierrc.json: missing
```
