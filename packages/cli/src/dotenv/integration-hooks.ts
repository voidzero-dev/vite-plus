// The hooks of the varlock integration, as Vite+ calls them.

import type { ConfigEnv, ConfigPluginContext, Plugin, UserConfig } from 'vite';
import { mergeConfig } from 'vite';

import { hookError } from '../utils/error.ts';

/** The config that the integration returns, without the ids that it leaves out of a bundle. */
interface IntegrationConfig {
  config: UserConfig;
  externals: ReadonlyArray<unknown>;
}

/**
 * Call the `config` hooks of the integration. They read the loaded env, and
 * Vite+ loads it in its own `config` hook.
 */
export async function callConfigHooks(
  context: ConfigPluginContext,
  plugins: ReadonlyArray<Plugin>,
  config: UserConfig,
  env: ConfigEnv,
): Promise<IntegrationConfig> {
  // The integration warns that it does not support `envDir`. Vite+ looks for
  // the schema there (`ownSchemaRoot`).
  const view: UserConfig = { ...config, envDir: undefined };
  let result: UserConfig = {};
  for (const { config: hook } of plugins) {
    const handler = typeof hook === 'object' ? hook.handler : hook;
    result = mergeConfig(result, (await handler?.call(context, view, env)) ?? {});
  }
  const { build: { rollupOptions: { external, ...rollupOptions } = {}, ...build } = {}, ...rest } =
    result;
  return {
    config: mergeConfig(rest, { build: { ...build, rollupOptions } }),
    externals: Array.isArray(external) ? external : [],
  };
}

const SERVER_INIT_MODULE = '\0varlock-ssr-init';

export interface HookOptions {
  /** The ids that stay out of a bundle. */
  externals: ReadonlyArray<unknown>;
  /** Whether the module that sets up `ENV` in server code has the resolved secrets. */
  serverInitHasSecrets: boolean;
}

/**
 * The hooks of `plugins` besides `config`, with two changes.
 *
 * - `resolveId` leaves `externals` out of a bundle. The integration sets the
 *   `external` option to an array. Vite merges that with a function `external`
 *   of the user, at the top level or in an environment, into an array that
 *   Rolldown rejects.
 * - `load` keeps the server init module out of the browser when it has secrets.
 */
export function integrationHooks(
  plugins: ReadonlyArray<Plugin>,
  { externals, serverInitHasSecrets }: HookOptions,
): Partial<Plugin> {
  // Only one plugin of the integration has other hooks than `config`.
  const merged: Partial<Plugin> = {};
  for (const plugin of plugins) {
    Object.assign(merged, plugin);
  }
  const { name: _name, enforce: _enforce, config: _config, ...hooks } = merged;
  const resolveId = typeof hooks.resolveId === 'object' ? hooks.resolveId.handler : hooks.resolveId;
  const load = typeof hooks.load === 'object' ? hooks.load.handler : hooks.load;
  return {
    ...hooks,
    resolveId(id, importer, options) {
      return externals.includes(id)
        ? { id, external: true }
        : resolveId?.call(this, id, importer, options);
    },
    load(id, options) {
      if (
        serverInitHasSecrets &&
        id === SERVER_INIT_MODULE &&
        this.environment.config.consumer === 'client'
      ) {
        throw hookError(
          'The browser cannot load the server init module of varlock, which has the resolved secrets.',
        );
      }
      return load?.call(this, id, options);
    },
  };
}
