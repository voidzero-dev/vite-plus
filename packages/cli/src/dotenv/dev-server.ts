// What `vp dev` adds to the varlock integration.

import fs from 'node:fs';

import type { HtmlTagDescriptor, Logger, ResolvedConfig, ViteDevServer } from 'vite';
import { normalizePath } from 'vite';

import type { LoadedEnvGraph } from './integration.ts';
import { absentPaths, loadedPaths } from './integration.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

/** The env files of `graph` that a dev server watches: also those that do not exist yet. */
function watchedEnvFiles(graph: LoadedEnvGraph): Array<string> {
  return [...loadedPaths(graph), ...absentPaths(graph)].flatMap((file) => {
    // A named pipe, such as an environment of 1Password, has no content to watch.
    const isPipe = fs.statSync(file, { throwIfNoEntry: false })?.isFile() === false;
    return isPipe ? [] : [normalizePath(file)];
  });
}

/**
 * Restart `vp dev` for every env file that varlock loads. The integration
 * lists only the files that exist, so a new `.env.staging` would change
 * nothing. It also lists Windows paths with backslashes, which Vite never
 * matches with the path of a changed file.
 */
export function watchEnvFiles(config: ResolvedConfig, graph: LoadedEnvGraph | undefined): void {
  const known = new Set(config.configFileDependencies);
  const files = graph === undefined ? [] : watchedEnvFiles(graph);
  config.configFileDependencies.push(...files.filter((file) => !known.has(file)));
}

/**
 * Call `refresh` before each restart of `server`. A restart runs vite.config.ts
 * first, whose code reads `process.env` and `ENV`: there, varlock keeps the
 * values of the last load. `refresh` returns what to do when the restart fails.
 */
export function refreshBeforeRestart(server: ViteDevServer, refresh: () => () => void): void {
  const restart = server.restart.bind(server);
  server.restart = async (forceOptimize) => {
    const { config } = server;
    const keepServer = refresh();
    await restart(forceOptimize);
    // Vite logs the error of a new config, and the server runs on with this one.
    if (server.config === config) {
      keepServer();
    }
  };
}

/**
 * The tag that sets up `ENV` in a page of `vp dev`. Without it, `ENV` returns
 * `undefined` for a secret and for an unknown key, in place of an error. The
 * integration sets it up only in the first module that the server transforms,
 * which is not a part of every page. Vite adds its `base` to the path.
 */
export const CLIENT_INIT_TAG: HtmlTagDescriptor = {
  tag: 'script',
  attrs: { type: 'module', src: '/@id/__x00__virtual:varlock-client-init' },
  injectTo: 'head-prepend',
};

/** The error of varlock for a response with the value of a sensitive item. */
export const LEAK_ERROR = /DETECTED LEAKED SENSITIVE CONFIG - (\S+)/;

const explainedLoggers = new WeakSet<Logger>();

/**
 * Say what to do when varlock stops a response that has a sensitive value.
 * With a short value such as `localhost`, that can be a file of Vite itself,
 * and then the app does not load.
 */
export function explainLeakErrors(logger: Logger): void {
  // A `customLogger` stays the same when the server restarts.
  if (explainedLoggers.has(logger)) {
    return;
  }
  explainedLoggers.add(logger);
  const logError = logger.error.bind(logger);
  logger.error = (message, options) => {
    const key = LEAK_ERROR.exec(options?.error?.message ?? '')?.[1];
    const hint =
      key === undefined
        ? ''
        : `\n  A response has the value of ${key}. If the value is not a secret, such as a host name, mark the item \`@public\` in ${DOTENV_SCHEMA_FILE}.`;
    logError(`${message}${hint}`, options);
  };
}
