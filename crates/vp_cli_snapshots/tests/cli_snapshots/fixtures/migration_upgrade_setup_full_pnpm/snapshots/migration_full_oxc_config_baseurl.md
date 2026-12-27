# migration_full_oxc_config_baseurl

## `vpt chmod +x fix-baseurl.mjs`


## `vpt json-edit package.json devDependencies '{"vite-plus":"^0.1.21"}'`


## `vpt write-file oxlint.config.ts 'export default { rules: { eqeqeq: '\''error'\'' } };
'`


## `vp migrate --full --no-interactive --no-hooks --no-agent --no-editor`

The full setup removes baseUrl before it imports oxlint.config.ts, so nothing blocks the type checks.

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  0.1.21 → <version>
    vite              → <version>
• 2 config updates applied
• Node version manager file migrated to .node-version
• Package manager settings configured
• Removed `vite` from pnpm peerDependencyRules: the core version now matches the bundled Vite
• Removed `vitest` from pnpm peerDependencyRules: the managed `vitest` is pinned to the real bundled Vitest version
→ Manual follow-up:
  - Remove the "volta" field from package.json
  - Run `vp check --fix`, since this update can change format and lint results. Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

```
import type { OxlintConfig } from 'vite-plus/lint';
import oxlintConfig from './oxlint.config.js';
import { defineConfig } from 'vite-plus';

const lintConfig = oxlintConfig as unknown as OxlintConfig;

export default defineConfig({
  lint: {
    ...lintConfig,
    options: { typeAware: true, typeCheck: lintConfig.options?.typeAware !== false, ...lintConfig.options },
    jsPlugins: [...(lintConfig.jsPlugins ?? []), { name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    rules: { 'vite-plus/prefer-vite-plus-imports': 'error', 'vite-plus/vitest-matcher-types': 'error', ...lintConfig.rules },
  },

});
```
