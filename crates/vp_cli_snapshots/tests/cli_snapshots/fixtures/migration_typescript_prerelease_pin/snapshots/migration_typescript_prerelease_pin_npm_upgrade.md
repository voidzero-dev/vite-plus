# migration_typescript_prerelease_pin_npm_upgrade

Vite+ 1.10 migration pinned typescript@7.1.0-beta, which the core of Vite+ 1.12.0 did not accept as a peer. The root also pins it in overrides, which npm requires to match the direct dependency. Migration upgrades both, so the next install without --force succeeds.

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
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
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
    "typescript": "7.1.2",
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "npm@11.21.3"
}
```
