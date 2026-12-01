import type { UserConfig } from 'tsdown';
import { defineConfig } from 'tsdown';

// The explicit type keeps the declaration portable. pnpm installs a second
// tsdown peer variant for the CLI, and TypeScript resolves both to one copy,
// so the inferred `defineConfig()` type would point into packages/cli.
const config: UserConfig = defineConfig({
  deps: {
    onlyBundle: false,
  },
});

export default config;
