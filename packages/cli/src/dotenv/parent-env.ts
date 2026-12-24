// The values that the parent processes resolved: `varlock run`, `vp dotenv exec`,
// or a command of Vite+ that started this one.
//
// They are not variables that the user set, so the schema of this app decides
// about them. And a secret stays one, also for a schema that does not have it.
// `__VARLOCK_ENV` has only the graph of the nearest process with a schema. So each
// process passes on what it knows, with a digest in place of each value.

import { createHash } from 'node:crypto';

import type { JsonObject } from '../utils/json-value.ts';
import { parseJsonObject } from '../utils/json-value.ts';
import { parseEnvGraph } from './env-graph.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { injectedText } from './integration.ts';
import { processState } from './process-state.ts';

/** The variable that has the values for the processes below this one. */
export const PARENT_VALUES = '__VARLOCK_PARENT_VALUES';

type ReadVariable = (name: string) => string | undefined;
type Decrypt = (blob: string, key: string) => string;

const digest = (name: string, text: string) =>
  createHash('sha256').update(`${name}=${text}`).digest('base64url');

/** The values that the nearest process passed on, by digest: whether each one is a secret. */
function inheritedValues(read: ReadVariable): JsonObject {
  try {
    return parseJsonObject(read(PARENT_VALUES) ?? '');
  } catch {
    return {};
  }
}

function parentGraph(read: ReadVariable, decrypt: Decrypt): LoadedEnvGraph | undefined {
  const blob = read('__VARLOCK_ENV') ?? '';
  const key = read('_VARLOCK_ENV_KEY') || read('VARLOCK_ENV_KEY') || '';
  try {
    return parseEnvGraph(blob) ?? parseEnvGraph(decrypt(blob, key));
  } catch {
    // No parent process has a schema, or this process does not have the key.
    return undefined;
  }
}

/**
 * Record the values of the parent processes. `read` gives a variable that this
 * process got from its parent. Returns the graph of the nearest process with a
 * schema.
 */
export function recordParentValues(
  read: ReadVariable,
  decrypt: Decrypt,
): LoadedEnvGraph | undefined {
  const graph = parentGraph(read, decrypt);
  const { config = {}, overrideKeys = [], settings } = graph ?? {};
  const values = inheritedValues(read);
  for (const [name, item] of Object.entries(config)) {
    // The user set those in `overrideKeys`.
    const text = overrideKeys.includes(name) ? undefined : injectedText(item, settings);
    if (text !== undefined) {
      values[digest(name, text)] = item.isSensitive === true;
    }
  }
  if (Object.keys(values).length > 0) {
    processState().parentValues = values;
    process.env[PARENT_VALUES] = JSON.stringify(values);
  }
  return graph;
}

/** Whether a parent process resolved `text` for the variable `name`. */
export function isParentValue(name: string, text: string | undefined): boolean {
  return text !== undefined && processState().parentValues?.[digest(name, text)] !== undefined;
}

/** Whether a parent process resolved `text` for the variable `name` as a secret. */
export function isParentSecret(name: string, text: string | undefined): boolean {
  return text !== undefined && processState().parentValues?.[digest(name, text)] === true;
}
