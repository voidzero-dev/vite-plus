export {
  // oxlint-disable-next-line import/export -- The explicit Vite+ defineConfig export takes precedence over Vite's star export.
  defineConfig,
  defineProject,
  lazyPlugins,
  // oxlint-disable-next-line import/export -- The explicit Vite+ loadEnv export takes precedence over Vite's star export.
  loadEnv,
  resolveConfigFromFile,
} from './define-config.ts';
export type { ResolveConfigFromFileOptions } from './define-config.ts';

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
