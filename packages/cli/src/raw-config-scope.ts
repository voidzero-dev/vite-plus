import { AsyncLocalStorage } from 'node:async_hooks';

import type { PluginOption } from 'vite';

import { CONFIG_METADATA_ENV } from './utils/constants.ts';

// Both scopes defer plugin factories. Only pack consumes plugins during resolution.
type ConfigScope = 'metadata' | 'pack';

// A bundled config can import a different ESM or CommonJS copy of vite-plus.
// Share the scope across copies without setting a process-wide environment flag.
const key = Symbol.for('vite-plus:raw-config-scope');
const host: typeof globalThis & { [key]?: AsyncLocalStorage<ConfigScope> } = globalThis;
export const rawConfigScope = (host[key] ??= new AsyncLocalStorage<ConfigScope>());

/** Whether the config is read only for its settings, in this process or for oxlint or oxfmt. */
export function isMetadataRead(): boolean {
  return rawConfigScope.getStore() === 'metadata' || process.env[CONFIG_METADATA_ENV] === '1';
}

// An external package can create and export its plugins at module scope. If its
// first import is a metadata read, caching [] would also disable later builds.
// Let Vite or tsdown initialize each factory once when it flattens the plugin list.
export function deferPlugins(
  factory: () => Array<PluginOption> | Promise<Array<PluginOption>>,
): Promise<Array<PluginOption>> {
  let plugins: Promise<Array<PluginOption>> | undefined;
  function load(): Promise<Array<PluginOption>> {
    if (isMetadataRead()) {
      return Promise.resolve([]);
    }
    return (plugins ??= Promise.resolve().then(factory));
  }
  return {
    [Symbol.toStringTag]: 'Promise',
    // oxlint-disable-next-line unicorn/no-thenable -- Vite awaits plugin entries when it flattens the list.
    then: (fulfilled, rejected) => load().then(fulfilled, rejected),
    catch: (rejected) => load().catch(rejected),
    finally: (settled) => load().finally(settled),
  };
}
