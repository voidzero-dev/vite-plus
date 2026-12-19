# migration_typescript_prerelease_pin_npm_beta

Vite+ 1.10 migration pinned typescript@7.1.0-beta, which core no longer accepts as a peer. With the direct vite alias, npm checks that peer again on the install after migration, which runs without --force.

## `npm install --ignore-scripts --force`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  npm <version>
• Dependencies:
    vite-plus   latest     → <version>
    typescript  7.1.0-beta → 7.1.2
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
