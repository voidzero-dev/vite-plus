// VitePress 1 loads vite.config.ts with its own Vite 5, so the dotenv plugins
// also run there. That Vite has no environments, calls `resolveId` for every
// import, and copies the client env for `define` before `configResolved`.

import path from 'node:path';

import type { Environment, Plugin, ResolvedConfig, ResolvedEnvironmentOptions } from 'vite';
import { loadEnv, resolveEnvPrefix } from 'vite';

import { isClientKey } from './vite-env-files.ts';

/** The options of a resolved config that decide its client env. */
export type ClientEnvConfig = Pick<
  ResolvedConfig,
  'define' | 'env' | 'envDir' | 'envPrefix' | 'mode' | 'root'
> &
  Partial<Pick<ResolvedConfig, 'environments'>>;

/** The environments of a config, none in Vite 5. */
export function viteEnvironments({
  environments = {},
}: Partial<Pick<ResolvedConfig, 'environments'>>): Array<ResolvedEnvironmentOptions> {
  return Object.values(environments);
}

/**
 * Whether a hook runs for a server. Without an environment, the `ssr` option of
 * the hook or of the build says it. Vite 8 can warn about a hook that reads it.
 */
export function isServer(
  environment: Environment | undefined,
  options: { ssr?: boolean | string } | undefined,
): boolean {
  return environment === undefined
    ? Boolean(options?.ssr)
    : environment.config.consumer === 'server';
}

/**
 * The context of a hook, for a plugin that reads the mode of its environment.
 * Without an environment, it gets one that has only the mode.
 */
export function withEnvironmentMode<T extends { environment?: Environment }>(
  context: T,
  isBuild: boolean,
): T {
  if (context.environment !== undefined) {
    return context;
  }
  const environment = { value: { mode: isBuild ? 'build' : 'dev' } };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The new object inherits the members of `context`.
  return Object.create(context, { environment }) as T;
}

/** Changes the client env of a config. */
type ClientEnvChange = (config: ClientEnvConfig) => void;

/** Whether a `define` key can end with `key`: identifiers with dots between them. */
function isDefinable(key: string): boolean {
  return key.split('.').every((part) => /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(part));
}

/**
 * Give client code its env in a build with Vite 5, where a change of
 * `config.env` in `configResolved` comes too late. `plugin`, whose `config` hook
 * Vite calls last, adds a `define` entry for each key. Vite itself then finds no
 * key: its parser accepts other lines of an env file than the one of Vite 8.
 *
 * `prepare` runs before `loadEnv` reads `process.env`, and returns the change
 * that `configResolved` makes, or `undefined` when the env needs none.
 *
 * Returns a function that gives a resolved config the env from before that
 * change, as Vite 8 does.
 */
export function defineClientEnv(
  plugin: Plugin,
  prepare: () => ClientEnvChange | undefined,
): (config: ResolvedConfig) => void {
  let restore: ((config: ResolvedConfig) => void) | undefined;
  plugin.config = {
    order: 'post',
    handler(config, { command, mode }) {
      // Vite 5 gives this hook no context. `this` is then `undefined`, or the
      // global object in the CommonJS build of Vite+.
      if (this?.meta !== undefined || command !== 'build') {
        return undefined;
      }
      const change = prepare();
      if (change === undefined) {
        return undefined;
      }
      const { define = {}, envPrefix } = config;
      const root = path.resolve(config.root ?? '');
      const envDir = path.resolve(root, config.envDir || '');
      // `resolveEnvPrefix` rejects an empty prefix. The own check of Vite 5 is
      // later, and does not see the prefixes of the user.
      const loaded = loadEnv(mode, envDir, resolveEnvPrefix(config));
      const env: ResolvedConfig['env'] = { ...loaded };
      change({ define, env, envDir, envPrefix, mode, root });
      const added: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) {
        const name = `import.meta.env.${key}`;
        // An entry for another name, such as `VITE_LIST[0]`, stops the build.
        if (isClientKey(key, config) && isDefinable(key) && !Object.hasOwn(define, name)) {
          added[name] = JSON.stringify(value);
        }
      }
      // No key has this prefix. Vite would add a returned one to those in an array.
      config.envPrefix = '\0';
      restore = (resolved) => {
        // Without a config file, it can be the object of the caller.
        config.envPrefix = envPrefix;
        Object.assign(resolved, { envPrefix });
        Object.assign(resolved.env, { ...loaded, ...resolved.env });
      };
      return { define: added };
    },
  };
  return (resolved) => restore?.(resolved);
}
