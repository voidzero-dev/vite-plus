# catalog_named

Migrate using Yarn's named catalog and explicit PnP linker without loading .pnp.cjs.

## `vp install`


## `vpt stat-file .pnp.cjs --assert file`

```
.pnp.cjs: file
```

## `node migrate-catalog.cjs`

```
VITE+ - The Unified Toolchain for the Web

▲ ⚠ Vite+ does not currently support Yarn Plug'n'Play (PnP).
◆ ✔ Switched Yarn to node-modules mode
● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  yarn <version>
• Dependencies:
    vite-plus  1.10.0 → <version>
    vite              → <version>
✓ Dependencies installed in <duration>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
Preserved catalog:tools
```
