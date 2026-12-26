# modern_pnpm_resolves_vitest_peer

pnpm 11.24 resolves the required Vitest peer to the same instance as Vite+ without a direct Vite dependency.

## `vpt json-edit package.json packageManager pnpm@11.24.0`


## `vpt json-edit library/package.json peerDependencies.vitest ^5`


## `vp migrate --no-interactive --no-hooks --no-agent --no-editor`


## `vpt print-file package.json`

```
{
  "name": "missing-peer-metadata",
  "private": true,
  "type": "module",
  "devDependencies": {
    "library": "file:./library",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  },
  "packageManager": "pnpm@11.24.0"
}
```

## `node check-modern-peer.mjs`

```
One Vitest instance uses the bundled Vite without a direct Vite dependency
```

## `node check-range-retry.mjs`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```
