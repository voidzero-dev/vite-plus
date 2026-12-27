# migration_typescript_prerelease_pin_pnpm_root_member

The pnpm workspace lists the root as a member. Migration reports the root upgrade once and the member upgrade in its own row.

## `pnpm install --ignore-scripts`


## `vp migrate --no-interactive --no-hooks`

```
VITE+ - The Unified Toolchain for the Web

● Formatting code...
● Code formatted
◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus                  latest     → <version>
    typescript                 7.1.1-rc   → 7.1.2
    typescript (packages/lib)  7.1.0-beta → 7.1.2
✓ Dependencies installed in <duration>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```
