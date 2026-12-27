# unused

After PnP conversion, the first migration removes the unused Oxlint provider from the manifest and lockfile.

## `vp install`


## `vpt stat-file .pnp.cjs --assert file`

```
.pnp.cjs: file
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
• 1 file had imports rewritten
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file rules.ts`

```
import { defineRule } from "vite-plus/lint/plugins";

export const rule = defineRule({ create: () => ({}) });
```

## `vpt print-file package.json`

```
{
  "name": "pnp-rules",
  "private": true,
  "devDependencies": {
    "typescript": "6.0.3",
    "vite-plus": "catalog:"
  },
  "resolutions": {
    "vite": "npm:@voidzero-dev/vite-plus-core@<version>"
  },
  "packageManager": "yarn@4.12.0"
}
```

## `node verify.cjs first unused`

```
```

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

This project is already using Vite+! Happy coding!
```

## `node verify.cjs second unused`

```
```
