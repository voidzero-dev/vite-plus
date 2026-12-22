export {
  defineConfig,
  defineProject,
  lazyPlugins,
  loadEnv,
  resolveConfigFromFile,
} from './define-config.ts';
export type { ResolveConfigFromFileOptions } from './define-config.ts';

// oxlint-disable-next-line import/export -- The explicit Vite+ exports take precedence over those of Vite's star export.
export * from 'vite';
// The declaration bundler needs explicit exports for the types used by vite-plus/config.
export type { ConfigEnv, UserConfig } from 'vite';

export {
  configDefaults,
  coverageConfigDefaults,
  defaultBrowserPort,
  defaultExclude,
  defaultInclude,
} from 'vitest/config';

export type {
  TestProjectConfiguration,
  TestProjectInlineConfiguration,
  TestTagDefinition,
  TestUserConfig,
  UserProjectConfigExport,
  UserProjectConfigFn,
  UserWorkspaceConfig,
  ViteUserConfig,
  ViteUserConfigExport,
  ViteUserConfigFn,
  ViteUserConfigFnObject,
  ViteUserConfigFnPromise,
  WatcherTriggerPattern,
} from 'vitest/config';
