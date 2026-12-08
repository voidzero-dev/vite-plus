import { AsyncLocalStorage } from 'node:async_hooks';

import type { PluginOption } from 'vite';

import { CONFIG_METADATA_ENV } from './utils/constants.ts';

// A bundled config can import a different ESM or CommonJS copy of vite-plus.
// Share the scope across copies without setting a process-wide environment flag.
const key = Symbol.for('vite-plus:raw-config-scope');
const host: typeof globalThis & { [key]?: AsyncLocalStorage<boolean> } = globalThis;
export const rawConfigScope = (host[key] ??= new AsyncLocalStorage<boolean>());

// An external package can create and export its plugins at module scope. If its
// first import is a metadata read, caching [] would also disable later builds.
// Let Vite consume the entry when a normal resolution flattens the plugin list.
export function deferMetadataPlugins(
  factory: () => Array<PluginOption> | Promise<Array<PluginOption>>,
): Promise<Array<PluginOption>> {
  let plugins: Promise<Array<PluginOption>> | undefined;
  function load(): Promise<Array<PluginOption>> {
    if (rawConfigScope.getStore() || process.env[CONFIG_METADATA_ENV] === '1') {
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
