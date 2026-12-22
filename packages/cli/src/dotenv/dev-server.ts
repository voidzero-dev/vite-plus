// What `vp dev` adds to the varlock integration.

import fs from 'node:fs';

import type { Logger, ResolvedConfig } from 'vite';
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

const LEAK_ERROR = /DETECTED LEAKED SENSITIVE CONFIG - (\S+)/;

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
