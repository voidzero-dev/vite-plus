// `import.meta.env` and `%KEY%` in HTML: the values that Vite gives to client code.

import fs from 'node:fs';
import path from 'node:path';

import type { ResolvedConfig } from 'vite';

import { hookError } from '../utils/error.ts';
import type { VarlockLoadState } from './integration.ts';
import { loadedPaths, loadedText, loadFailed } from './integration.ts';
import { isVitestConfig } from './process-schema.ts';
import { DOTENV_SCHEMA_FILE, realPath } from './varlock.ts';
import { warnOnce } from './warn-once.ts';

/** Keys that Vite+ removed from the client env for one reason. */
export interface RemovedKeys {
  keys: ReadonlyArray<string>;
  /** Why some of the keys are not there, as the end of a sentence with "because". */
  reason: (keys: string) => string;
  fix: string;
}

export interface ClientEnvOptions {
  /** Whether the user set the key in the environment of the command. */
  isSetByUser: (key: string) => boolean;
  /**
   * Whether a key stays that the graph does not have. The loaded schema does
   * not describe the env files of a test project without a schema.
   */
  keepsUndeclared: boolean;
}

// varlock keeps the whole resolved graph and its settings in these variables.
const VARLOCK_VARIABLE = /^_{1,2}VARLOCK_/;

/** The env files that Vite reads for the client env and that varlock did not load. */
function unloadedEnvFiles(config: ResolvedConfig, state: VarlockLoadState): Array<string> {
  if (config.envDir === false) {
    return [];
  }
  const directory = config.envDir;
  const graph = state.varlockLoadedEnv;
  const loaded = new Set((graph === undefined ? [] : loadedPaths(graph)).map(realPath));
  return ['.env', '.env.local', `.env.${config.mode}`, `.env.${config.mode}.local`].filter(
    (name) => {
      const file = path.join(directory, name);
      return fs.existsSync(file) && !loaded.has(realPath(file));
    },
  );
}

function sensitiveKeys(keys: ReadonlyArray<string>, prefix: string): RemovedKeys {
  return {
    keys,
    reason: (names) => `varlock treats ${names} as sensitive`,
    fix: `Mark an item whose value is not a secret \`@public\` in ${DOTENV_SCHEMA_FILE}, or set \`@defaultSensitive=inferFromPrefix('${prefix}')\` in its header. Read a secret in server code only, through \`ENV\` from varlock/env.`,
  };
}

function unloadedKeys(keys: ReadonlyArray<string>, files: ReadonlyArray<string>): RemovedKeys {
  return {
    keys,
    reason: (names) =>
      files.length > 0
        ? `varlock does not load ${files.join(' or ')}, which sets ${names}`
        : `varlock has no value for ${names}`,
    fix: 'Set the value in a file that varlock loads, so that varlock validates it and `ENV` has it too.',
  };
}

/** The keys that the config sets itself through `define`, for any environment. */
function definedKeys(config: ResolvedConfig): Set<string> {
  const defines = [
    config.define,
    ...Object.values(config.environments).map((environment) => environment.define),
  ];
  return new Set(defines.flatMap((define) => Object.keys(define ?? {})));
}

/**
 * Give Vite's client env the values of the env graph: public values only.
 * Returns the removed keys.
 *
 * varlock writes every resolved value into `process.env`, sensitive ones
 * included, and Vite's `loadEnv` copies each `process.env` key with an env
 * prefix (`VITE_`) into `config.env`, which becomes `import.meta.env` in the
 * browser. A value that only varlock knows, such as a decrypted or
 * secret-manager value, would then reach client code in `vp dev`. Vite also
 * reads its own env files, which varlock does not load when `@currentEnv`
 * selects another environment. So for each key with an env prefix, the graph
 * decides: a public item sets the value, and a sensitive item or a key without
 * a value in the graph goes. A key that the user set in the environment of
 * the command, and that the graph does not have, stays.
 *
 * `MODE`, `DEV`, `PROD`, `SSR`, and `BASE_URL` come from Vite, even when the
 * schema declares an item of that name.
 */
export function filterClientEnv(
  config: ResolvedConfig,
  state: VarlockLoadState,
  { isSetByUser, keepsUndeclared }: ClientEnvOptions,
): Array<RemovedKeys> {
  const items = state.varlockLoadedEnv?.config ?? {};
  const prefixes = [config.envPrefix ?? 'VITE_'].flat();
  const defined = definedKeys(config);
  const sensitive: Array<string> = [];
  const unloaded: Array<string> = [];
  for (const key of new Set([...Object.keys(config.env), ...Object.keys(items)])) {
    if (!prefixes.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    const item = Object.hasOwn(items, key) ? items[key] : undefined;
    const value = item === undefined ? undefined : loadedText(item);
    if (value !== undefined && !item?.isSensitive) {
      config.env[key] = value;
      continue;
    }
    const isInternal = VARLOCK_VARIABLE.test(key);
    const stays =
      !item?.isSensitive && !isInternal && ((keepsUndeclared && !item) || isSetByUser(key));
    if (stays || !Object.hasOwn(config.env, key)) {
      continue;
    }
    delete config.env[key];
    if (!isInternal && !defined.has(`import.meta.env.${key}`)) {
      (item?.isSensitive ? sensitive : unloaded).push(key);
    }
  }
  return [
    sensitiveKeys(sensitive, prefixes[0]),
    unloadedKeys(unloaded, unloadedEnvFiles(config, state)),
  ].filter(({ keys }) => keys.length > 0);
}

/** Say which keys `filterClientEnv` removed, unless the errors of varlock come first. */
export function warnAboutRemovedKeys(
  config: ResolvedConfig,
  state: VarlockLoadState,
  removed: ReadonlyArray<RemovedKeys>,
): void {
  if (loadFailed(state)) {
    return;
  }
  for (const { keys, reason, fix } of removed) {
    const names = keys.join(', ');
    warnOnce(
      config,
      isVitestConfig(config)
        ? `\`vp build\` removes ${names} from import.meta.env, because ${reason(names)}. Tests that run in Node.js still read the values. ${fix}`
        : `Removed ${names} from import.meta.env, because ${reason(names)}. ${fix}`,
    );
  }
}

/**
 * Fail when `html` has `%KEY%` for a removed key. Vite copies `config.env` for
 * HTML when it creates its HTML plugin, before `configResolved`, so the
 * removed values are still there. This check runs before that replacement.
 */
export function checkHtml(html: string, page: string, removed: ReadonlyArray<RemovedKeys>): void {
  for (const { keys, reason, fix } of removed) {
    const used = keys.filter((key) => html.includes(`%${key}%`));
    if (used.length > 0) {
      const reads = used.map((key) => `%${key}%`).join(', ');
      throw hookError(`${page} has ${reads}, but ${reason(used.join(', '))}. ${fix}`);
    }
  }
}
