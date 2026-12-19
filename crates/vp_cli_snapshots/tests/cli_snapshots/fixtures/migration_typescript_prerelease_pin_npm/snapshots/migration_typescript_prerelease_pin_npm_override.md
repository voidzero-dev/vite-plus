# migration_typescript_prerelease_pin_npm_override

The root also pins typescript@7.1.0-beta in overrides. npm rejects an override that differs from the direct dependency, so migration upgrades both in one write and an unforced install succeeds.

## `vpt write-file package.json '{
  "name": "migration-typescript-prerelease-pin-npm",
  "private": true,
  "type": "module",
  "devDependencies": {
    "typescript": "7.1.0-beta",
    "vite": "8.4.1"
  },
  "overrides": {
    "typescript": "7.1.0-beta"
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
    typescript  7.1.0-beta → 7.1.2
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
    "typescript": "7.1.2",
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "npm@11.21.3"
}
```
