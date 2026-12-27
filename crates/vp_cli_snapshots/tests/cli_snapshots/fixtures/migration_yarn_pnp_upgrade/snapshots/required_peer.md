# required_peer

A single migration provides the Vitest peer discovered after Yarn switches to node-modules. A second migration leaves the manifest and lockfile unchanged.

## `vpt stat-file node_modules --assert missing`

```
node_modules: missing
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Vite+ does not currently support Yarn Plug'n'Play (PnP).
◆ ✔ Switched Yarn to node-modules mode
● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  yarn <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt stat-file node_modules/vite-plugin-gherkin/package.json --assert file`

```
node_modules/vite-plugin-gherkin/package.json: file
```

## `vpt print-file package.json`

```
{
  "name": "pnp-plugin-consumer",
  "private": true,
  "devDependencies": {
    "vite-plugin-gherkin": "file:./plugin",
    "vite-plus": "catalog:",
    "vitest": "catalog:"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>",
    "vitest": "<version>"
  },
  "packageManager": "yarn@4.12.0"
}
```

## `vpt print-file .yarnrc.yml`

```
nodeLinker: node-modules
npmPreapprovedPackages:
  - vite-plus
  - "@voidzero-dev/*"
  - oxlint
  - "@oxlint/*"
  - tsrs
  - "@tsrs/*"
  - oxfmt
  - "@oxfmt/*"
  - "@oxc-project/*"
  - vitest
  - "@vitest/*"
catalog:
  vite: npm:@voidzero-dev/vite-plus-core@<version>
  vitest: <version>
  vite-plus: <version>
```

## `node verify-peer.cjs first`

```
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `node verify-peer.cjs second`

```
```
