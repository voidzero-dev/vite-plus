// `import.meta.env` and `%KEY%` in HTML: the values that Vite gives to client code.

import path from 'node:path';

import type { ResolvedConfig } from 'vite';

import { hookError } from '../utils/error.ts';
import { realPath } from '../utils/path.ts';
import type { LoadedEnvGraph, VarlockLoadState } from './integration.ts';
import {
  loadedEnvironment,
  loadedPaths,
  loadedText,
  loadFailed,
  VARLOCK_VARIABLE,
} from './integration.ts';
import { isVitestConfig } from './process-schema.ts';
import { itemNames } from './schema-items.ts';
import { DOTENV_SCHEMA_FILE, readSchemas } from './varlock.ts';
import type { ViteEnvFile } from './vite-env-files.ts';
import { envPrefixes, isClientKey, viteEnvFiles } from './vite-env-files.ts';
import type { ClientEnvConfig } from './vite5.ts';
import { viteEnvironments } from './vite5.ts';
import { warnOnce } from './warn-once.ts';

/** Keys that Vite+ removed from the client env for one reason. */
export interface RemovedKeys {
  keys: ReadonlyArray<string>;
  /** Why some of the keys are not there, as the end of a sentence with "because". */
  reason: (keys: string) => string;
  fix: string;
}

export interface ClientEnvOptions {
  /** Whether the environment of this process has the key, for a key without a value in the graph. */
  isInEnvironment: (key: string) => boolean;
  /** Whether the environment has a secret for the key that the parent process resolved. */
  isParentSecret: (key: string) => boolean;
  /**
   * Whether a key stays that the graph does not have. The loaded schema does
   * not describe the env files of a test project without a schema.
   */
  keepsUndeclared: boolean;
}

/** The texts of the schema and of the files that it imports: all but the files with values. */
function schemaTexts(graph: LoadedEnvGraph): Array<string> {
  const environment = loadedEnvironment(graph);
  const valueFiles = new Set(
    ['.env', `.env.${environment}`].flatMap((name) => [name, `${name}.local`]),
  );
  const files = loadedPaths(graph).filter((file) => !valueFiles.has(path.basename(file)));
  return readSchemas(files).map(({ schema }) => schema);
}

/** The reasons for `keys`, which varlock treats as sensitive. */
function sensitiveKeys(
  keys: ReadonlyArray<string>,
  graph: LoadedEnvGraph,
  prefix: string,
): Array<RemovedKeys> {
  const schemas = schemaTexts(graph);
  const declared = new Set(schemas.flatMap(itemNames));
  const header = schemas.some((schema) => schema.includes('inferFromPrefix('))
    ? ''
    : `, or set \`@defaultSensitive=inferFromPrefix('${prefix}')\` in its header`;
  return [
    {
      keys: keys.filter((key) => !declared.has(key)),
      reason: (names) =>
        `${DOTENV_SCHEMA_FILE} does not declare ${names}, and varlock treats an undeclared variable as sensitive`,
      fix: `Declare such a variable in ${DOTENV_SCHEMA_FILE}, with \`@public\` when its value is not a secret.`,
    },
    {
      keys: keys.filter((key) => declared.has(key)),
      reason: (names) => `varlock treats ${names} as sensitive`,
      fix: `Mark an item whose value is not a secret \`@public\` in ${DOTENV_SCHEMA_FILE}${header}. Read a secret in server code only, through \`ENV\` from varlock/env.`,
    },
  ];
}

/**
 * The reasons for `keys`, which have no value in the graph. A key that neither an
 * env file nor the parent process sets needs none: the schema of a test project
 * that does not run set it.
 */
function keysWithoutValue(
  keys: ReadonlyArray<string>,
  files: ReadonlyArray<ViteEnvFile>,
  isParentSecret: ClientEnvOptions['isParentSecret'],
): Array<RemovedKeys> {
  const setBy = (key: string, isLoaded: boolean) =>
    files.some((file) => file.isLoaded === isLoaded && file.keys.has(key));
  const unloaded = keys.filter((key) => setBy(key, false));
  const sources = files.filter(
    (file) => !file.isLoaded && unloaded.some((key) => file.keys.has(key)),
  );
  const names = sources.map(({ name }) => name).join(' and ');
  return [
    {
      keys: unloaded,
      reason: (list) =>
        `varlock does not load ${names}, which ${sources.length === 1 ? 'sets' : 'set'} ${list}`,
      fix: 'Set the value in a file that varlock loads, so that varlock validates it and `ENV` has it too.',
    },
    {
      keys: keys.filter((key) => !unloaded.includes(key) && setBy(key, true)),
      reason: (list) => `varlock has no value for ${list}`,
      fix: `Check the item in ${DOTENV_SCHEMA_FILE}.`,
    },
    {
      keys: keys.filter((key) => !files.some((file) => file.keys.has(key)) && isParentSecret(key)),
      reason: (list) =>
        `the parent process, such as \`vp dotenv exec\`, resolved ${list} as a secret`,
      fix: `Mark an item whose value is not a secret \`@public\` in the ${DOTENV_SCHEMA_FILE} of that process.`,
    },
  ];
}

/**
 * Warn about client code that imports `varlock/env` when the config has no
 * schema. `ENV` throws no error in a browser then: each value is `undefined`.
 */
export function warnAboutMissingEnv(config: ResolvedConfig): void {
  if (config.plugins.some(({ name }) => name.includes('varlock'))) {
    // Another integration of varlock gives `ENV` its values.
    return;
  }
  const [reason, fix] =
    config.dotenv?.schema === false
      ? ['`dotenv.schema` is `false`', 'Remove the option']
      : [
          `${realPath(config.root)} has no ${DOTENV_SCHEMA_FILE}`,
          'Add the file, also to the image of a container build',
        ];
  warnOnce(
    config,
    `Client code imports \`varlock/env\`, but ${reason}, so each value of \`ENV\` is \`undefined\` there. ${fix}, or read \`import.meta.env\`.`,
  );
}

/** The keys that the config sets itself through `define`, for any environment. */
function definedKeys(config: ClientEnvConfig): Set<string> {
  const defines = [
    config.define,
    ...viteEnvironments(config).map((environment) => environment.define),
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
 * a value in the graph goes. A key that the environment of this process has and
 * the graph has not, stays: the user set it in the shell or in vite.config.ts.
 * An empty key without a value in the graph stays too, because both agree.
 *
 * `MODE`, `DEV`, `PROD`, `SSR`, and `BASE_URL` come from Vite, even when the
 * schema declares an item of that name.
 */
export function filterClientEnv(
  config: ClientEnvConfig,
  state: VarlockLoadState,
  { isInEnvironment, isParentSecret, keepsUndeclared }: ClientEnvOptions,
): Array<RemovedKeys> {
  const graph = state.varlockLoadedEnv;
  const items = graph?.config ?? {};
  const defined = definedKeys(config);
  const sensitive: Array<string> = [];
  const withoutValue: Array<string> = [];
  for (const key of new Set([...Object.keys(config.env), ...Object.keys(items)])) {
    if (!isClientKey(key, config)) {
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
      !item?.isSensitive && !isInternal && ((keepsUndeclared && !item) || isInEnvironment(key));
    const isEmpty = value === undefined && config.env[key] === '';
    if (stays || isEmpty || !Object.hasOwn(config.env, key)) {
      continue;
    }
    delete config.env[key];
    if (!isInternal && !defined.has(`import.meta.env.${key}`)) {
      (item?.isSensitive ? sensitive : withoutValue).push(key);
    }
  }
  const files = withoutValue.length > 0 ? viteEnvFiles(config, graph) : [];
  return [
    ...(graph === undefined || sensitive.length === 0
      ? []
      : sensitiveKeys(sensitive, graph, envPrefixes(config)[0])),
    ...keysWithoutValue(withoutValue, files, isParentSecret),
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

/**
 * Replace `%KEY%` in the page of a build with the value of the client env.
 * Vite would use the copy that `checkHtml` describes. Its values come from
 * `process.env`, where another build can have its own ones at that time.
 */
export function replaceHtmlKeys(
  html: string,
  { define = {}, env }: Pick<ResolvedConfig, 'define' | 'env'>,
): string {
  return html.replaceAll(/%(\S+?)%/g, (text, key: string) =>
    Object.hasOwn(env, key) && !Object.hasOwn(define, `import.meta.env.${key}`)
      ? String(env[key])
      : text,
  );
}
