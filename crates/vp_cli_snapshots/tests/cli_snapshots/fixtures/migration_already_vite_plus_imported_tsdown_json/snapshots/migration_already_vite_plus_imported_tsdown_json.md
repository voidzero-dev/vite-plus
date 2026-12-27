# migration_already_vite_plus_imported_tsdown_json

An existing Vite+ project reads its pack config from tsdown.config.json through an import, so migration must keep the file.

## `vp migrate --no-interactive`

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt stat-file tsdown.config.json --assert file`

the imported config is kept

```
tsdown.config.json: file
```

## `vpt print-file vite.config.ts`

the import is unchanged

```
import { defineConfig } from 'vite-plus';
import tsdownConfig from './tsdown.config.json' with { type: 'json' };

export default defineConfig({
  pack: tsdownConfig,
});
```
