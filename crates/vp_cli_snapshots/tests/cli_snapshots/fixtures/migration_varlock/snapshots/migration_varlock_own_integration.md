# migration_varlock_own_integration

A config that sets dotenv.schema to false keeps its own varlockVitePlugin(), and the migration does not ask about it.

## `vpt json-edit package.json devDependencies.vite-plus latest`


## `vpt write-file vite.config.ts 'import { varlockVitePlugin } from '\''@varlock/vite-integration'\'';
import { defineConfig } from '\''vite-plus'\'';

export default defineConfig({
  dotenv: { schema: false },
  plugins: [varlockVitePlugin({ ssrEntryModuleIds: ['\''src/server.ts'\''] })],
});
'`


## `vp migrate --no-interactive --full --no-hooks --no-agent --no-editor`

no varlock migration and no warning

```
VITE+ - The Unified Toolchain for the Web

◇ Updated . to Vite+ <version>
• Node <version>  pnpm <version>
• Dependencies:
    vite-plus  latest → <version>
    vite              → <version>
• Package manager settings configured
→ Manual follow-up:
  - Run `vp check --fix` for new formatting or lint issues.
    Release notes: https://github.com/voidzero-dev/vite-plus/releases
```

## `vpt print-file vite.config.ts`

the config stays as it is

```
import { varlockVitePlugin } from '@varlock/vite-integration';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  dotenv: { schema: false },
  plugins: [varlockVitePlugin({ ssrEntryModuleIds: ['src/server.ts'] })],
});
```

## `vpt grep-file package.json @varlock/vite-integration`

```
package.json: found "@varlock/vite-integration"
```
