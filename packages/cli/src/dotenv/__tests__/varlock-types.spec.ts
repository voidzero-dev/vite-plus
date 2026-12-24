import type {
  ensureVarlockEnvFresh,
  refreshVarlockEnv,
  varlockLastError,
  varlockLoadedEnv,
  varlockVitePlugin,
  VarlockVitePluginOptions,
} from '@varlock/vite-integration';
import { describe, expectTypeOf, it } from 'vitest';

import type {
  LoadedEnvGraph,
  LoadedEnvItem,
  VarlockIntegration,
  VarlockPluginOptions,
} from '../integration.ts';
import type { DotenvOptions } from '../vite-plugin.ts';

/** The exports of the integration that Vite+ uses, with their published types. */
interface Integration {
  varlockLastError: typeof varlockLastError;
  varlockLoadedEnv: typeof varlockLoadedEnv;
  varlockVitePlugin: typeof varlockVitePlugin;
  ensureVarlockEnvFresh: typeof ensureVarlockEnvFresh;
  refreshVarlockEnv: typeof refreshVarlockEnv;
}
type LoadedGraph = Integration['varlockLoadedEnv'];
type LoadedItem = LoadedGraph['config'][string];
type LoadedSource = LoadedGraph['sources'][number];

// `integration.ts` declares the types of the integration that Vite+ uses, so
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
    type Options = Pick<VarlockVitePluginOptions, keyof VarlockPluginOptions>;
    expectTypeOf<Options>().toEqualTypeOf<VarlockPluginOptions>();
  });

  it('keep `dotenv.ssrInjectMode` equal to the modes of the integration', () => {
    expectTypeOf<DotenvOptions['ssrInjectMode']>().toEqualTypeOf<
      VarlockVitePluginOptions['ssrInjectMode']
    >();
  });

  // Every field of the local types is optional, so a renamed field still
  // extends them. These assertions name each field.
  it('read fields that the loaded graph has', () => {
    expectTypeOf<Exclude<keyof LoadedEnvGraph, keyof LoadedGraph>>().toBeNever();
    expectTypeOf<LoadedGraph['errors']>().toEqualTypeOf<LoadedEnvGraph['errors']>();
    expectTypeOf<LoadedGraph['basePath']>().toEqualTypeOf<LoadedEnvGraph['basePath']>();
    expectTypeOf<LoadedGraph['absentSourcePaths']>().toEqualTypeOf<
      LoadedEnvGraph['absentSourcePaths']
    >();
    expectTypeOf<LoadedGraph['overrideKeys']>().toEqualTypeOf<LoadedEnvGraph['overrideKeys']>();
    expectTypeOf<LoadedGraph['frozen']>().toEqualTypeOf<LoadedEnvGraph['frozen']>();
    type Settings = NonNullable<LoadedEnvGraph['settings']>;
    expectTypeOf<Pick<LoadedGraph['settings'], keyof Settings>>().toEqualTypeOf<Settings>();
    expectTypeOf<LoadedSource['path']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<LoadedSource['enabled']>().toEqualTypeOf<boolean>();
  });

  it('read fields that a loaded item has', () => {
    expectTypeOf<Exclude<keyof LoadedEnvItem, keyof LoadedItem>>().toBeNever();
    expectTypeOf<LoadedItem['isSensitive']>().toEqualTypeOf<boolean>();
    expectTypeOf<LoadedItem['envStr']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<LoadedItem['preventLeaks']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<LoadedItem['isDynamic']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<NonNullable<LoadedItem['boot']>['required']>().toEqualTypeOf<boolean>();
  });
});
