import type {
  varlockLastError,
  varlockLoadedEnv,
  varlockVitePlugin,
  VarlockVitePluginOptions,
} from '@varlock/vite-integration';
import { describe, expectTypeOf, it } from 'vitest';

import type { DotenvOptions, VarlockIntegration, VarlockPluginOptions } from '../vite-plugin.ts';

/** The exports of the integration that Vite+ uses, with their published types. */
interface Integration {
  varlockLastError: typeof varlockLastError;
  varlockLoadedEnv: typeof varlockLoadedEnv;
  varlockVitePlugin: typeof varlockVitePlugin;
}
type LoadedGraph = Integration['varlockLoadedEnv'];
type LoadedItem = LoadedGraph['config'][string];
type LoadedSource = LoadedGraph['sources'][number];

// `vite-plugin.ts` declares the types of the integration that it uses, so
// that the published declarations do not import `varlock`. These assertions
// fail the type check when a new version of the integration changes them.
describe('the local types of the varlock Vite integration', () => {
  it('accept the module that the integration exports', () => {
    expectTypeOf<Integration>().toExtend<VarlockIntegration>();
    expectTypeOf<Integration['varlockLastError']>().toEqualTypeOf<
      VarlockIntegration['varlockLastError']
    >();
  });

  it('name plugin options that the integration has, with the same types', () => {
    expectTypeOf<VarlockVitePluginOptions['rootDir']>().toEqualTypeOf<
      VarlockPluginOptions['rootDir']
    >();
    expectTypeOf<VarlockVitePluginOptions['ssrInjectMode']>().toEqualTypeOf<
      VarlockPluginOptions['ssrInjectMode']
    >();
  });

  it('keep `dotenv.ssrInjectMode` equal to the modes of the integration', () => {
    expectTypeOf<DotenvOptions['ssrInjectMode']>().toEqualTypeOf<
      VarlockVitePluginOptions['ssrInjectMode']
    >();
  });

  it('read fields that the loaded graph has', () => {
    expectTypeOf<LoadedGraph>().toHaveProperty('errors');
    expectTypeOf<LoadedItem>().toHaveProperty('value');
    expectTypeOf<LoadedItem>().toHaveProperty('isSensitive').toEqualTypeOf<boolean>();
    expectTypeOf<LoadedGraph>().toHaveProperty('basePath').toEqualTypeOf<string | undefined>();
    expectTypeOf<LoadedSource>().toHaveProperty('path').toEqualTypeOf<string | undefined>();
    expectTypeOf<LoadedSource>().toHaveProperty('enabled').toEqualTypeOf<boolean>();
  });
});
