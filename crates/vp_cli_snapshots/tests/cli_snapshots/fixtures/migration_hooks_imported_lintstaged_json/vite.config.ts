import { defineConfig } from 'vite-plus';
import lintStaged from './.lintstagedrc.json' with { type: 'json' };

export default defineConfig({
  define: { __STAGED_CONFIG__: JSON.stringify(lintStaged) },
});
