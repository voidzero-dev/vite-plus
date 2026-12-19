# migration_typescript_prerelease_pin_npm_first

A first migration replaces the direct vite dependency with the core alias, so it must also upgrade the typescript@7.1.1-rc pin that core rejects. A second migration then changes nothing.

## `vpt write-file package.json '{
  "name": "migration-typescript-prerelease-pin-npm",
  "private": true,
  "type": "module",
  "devDependencies": {
    "typescript": "7.1.1-rc",
    "vite": "^8.0.0"
  },
  "packageManager": "npm@11.21.3"
}
'`


## `npm install --ignore-scripts`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Migrated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    typescript  7.1.1-rc → 7.1.2
✓ Dependencies installed in <duration>
• 1 config update applied
```

## `npm install --ignore-scripts`


## `vpt cp package.json package.json.before`


## `vpt cp package-lock.json package-lock.json.before`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `node compare-files.mjs package.json.before package.json package-lock.json.before package-lock.json`

```
package.json: unchanged
package-lock.json: unchanged
```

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
