# migration_typescript_prerelease_pin_npm_rc

The same check for the typescript@7.1.1-rc pin from Vite+ 1.11 migration.

## `vpt json-edit package.json devDependencies.typescript 7.1.1-rc`


## `npm install --ignore-scripts --force`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus   latest   → <version>
    typescript  7.1.1-rc → 7.1.2
✓ Dependencies installed in <duration>
• Package manager settings configured
```

## `npm install --ignore-scripts`


## `vpt print-file package.json`

```
{
  "name": "migration-typescript-prerelease-pin-npm",
  "private": true,
  "type": "module",
  "devDependencies": {
    "typescript": "7.1.2",
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vite-plus": "<version>"
  },
  "overrides": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "npm@11.21.3"
}
```
