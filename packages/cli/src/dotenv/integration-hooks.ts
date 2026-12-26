// The hooks of the varlock integration, as Vite+ calls them.

import type { ConfigEnv, ConfigPluginContext, Plugin, UserConfig } from 'vite';
import { mergeConfig } from 'vite';

import { hookError } from '../utils/error.ts';
import { currentKey, recordTemporaryKey, requireOwnKey } from './encryption-key.ts';
import { isServer, withEnvironmentMode } from './vite5.ts';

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
  const key = currentKey();
  let result: UserConfig = {};
  for (const { config: hook } of plugins) {
    const handler = typeof hook === 'object' ? hook.handler : hook;
    result = mergeConfig(result, (await handler?.call(context, view, env)) ?? {});
  }
  recordTemporaryKey(key);
  const { build: { rollupOptions: { external, ...rollupOptions } = {}, ...build } = {}, ...rest } =
    result;
  return {
    config: mergeConfig(rest, { build: { ...build, rollupOptions } }),
    externals: Array.isArray(external) ? external : [],
  };
}

/** The module that sets up `ENV` in server code. */
const SERVER_INIT_MODULE = '\0varlock-ssr-init';

/** The call in that module that writes the env into the process. */
const SERVER_INIT_CALL = 'initVarlockRuntime();';

export interface HookOptions {
  /** The ids that stay out of a bundle. */
  externals: ReadonlyArray<unknown>;
  /** Whether the server init module has the resolved secrets. */
  serverInitHasSecrets: boolean;
  /** Whether that module is in the output of a build, and `@encryptInjectedEnv` encrypts them. */
  serverInitNeedsKey?: boolean;
  /** The code in place of the call in the server init module. */
  serverInitCode?: string;
  /** Whether the config is one of a build. */
  isBuild?: boolean;
  /** Runs a hook with the env of this config (`KeptEnv`). */
  withOwnEnv?: <T>(action: () => T) => T;
}

/** The function of `hook`. The integration sets no options for its hooks. */
export function handlerOf<T>(hook: T | { handler: T } | undefined): T | undefined {
  return typeof hook === 'object' && hook !== null && 'handler' in hook ? hook.handler : hook;
}

const call = <T>(action: () => T): T => action();

/**
 * The hooks of `plugins` besides `config`, with five changes.
 *
 * - `resolveId` leaves `externals` out of a bundle. The integration sets the
 *   `external` option to an array. Vite merges that with a function `external`
 *   of the user, at the top level or in an environment, into an array that
 *   Rolldown rejects.
 * - `load` keeps the server init module out of the browser when it has secrets,
 *   and puts `serverInitCode` into it.
 * - `withOwnEnv` runs each hook that writes values into the output. These hooks
 *   read the env that is loaded, and they do not wait for anything, so no other
 *   config can replace it while one of them runs.
 * - `load` and `transform` get the mode of this config also in Vite 5, which has
 *   no environments. The integration takes the one of the last config in the
 *   process then, and for a dev server it writes all item names into client code.
 * - `transformIndexHtml` runs before Vite takes the module scripts out of a page,
 *   as the replacement of `%VITE_KEY%` does.
 */
export function integrationHooks(
  plugins: ReadonlyArray<Plugin>,
  {
    externals,
    serverInitHasSecrets,
    serverInitNeedsKey = false,
    serverInitCode,
    isBuild = false,
    withOwnEnv = call,
  }: HookOptions,
): Partial<Plugin> {
  // Only one plugin of the integration has other hooks than `config`.
  const merged: Partial<Plugin> = {};
  for (const plugin of plugins) {
    Object.assign(merged, plugin);
  }
  const { name: _name, enforce: _enforce, config: _config, ...hooks } = merged;
  const resolveId = handlerOf(hooks.resolveId);
  const load = handlerOf(hooks.load);
  const transform = handlerOf(hooks.transform);
  const renderChunk = handlerOf(hooks.renderChunk);
  const transformIndexHtml = handlerOf(hooks.transformIndexHtml);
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
        !isServer(this.environment, options)
      ) {
        throw hookError(
          'The browser cannot load the server init module of varlock, which has the resolved secrets.',
        );
      }
      if (serverInitNeedsKey && id === SERVER_INIT_MODULE) {
        requireOwnKey();
      }
      const result = withOwnEnv(() => load?.call(withEnvironmentMode(this, isBuild), id, options));
      return serverInitCode !== undefined && id === SERVER_INIT_MODULE && typeof result === 'string'
        ? result.replace(SERVER_INIT_CALL, serverInitCode)
        : result;
    },
    transform(code, id, options) {
      return withOwnEnv(() =>
        transform?.call(withEnvironmentMode(this, isBuild), code, id, options),
      );
    },
    renderChunk(code, chunk, options, meta) {
      return withOwnEnv(() => renderChunk?.call(this, code, chunk, options, meta));
    },
    // The integration removes this hook for SvelteKit.
    ...(transformIndexHtml !== undefined && {
      transformIndexHtml: {
        order: 'pre',
        handler(html, page) {
          return withOwnEnv(() => transformIndexHtml.call(this, html, page));
        },
      },
    }),
  };
}
