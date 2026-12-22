// The items of a new schema whose value is another one than before. varlock and
// Vite do not read each text of an env file in the same way.

import type { LoadedEnvGraph } from './integration.ts';
import { loadedText } from './integration.ts';
import { withEnvironment } from './vite-env-files.ts';

/** A Vite mode without env files of its own. */
const NO_MODE = 'none';

/**
 * The public items of `graph` for which Vite gives another text to the code of the
 * app in `directory`, in the mode `mode`. varlock masks the secrets in `graph`.
 */
export async function changedItems(
  directory: string,
  graph: LoadedEnvGraph,
  mode: string = NO_MODE,
): Promise<Array<string>> {
  const { loadEnv } = await import('vite');
  const before = withEnvironment({ ...process.env }, () => loadEnv(mode, directory, ''));
  const errors = graph.errors?.configItems ?? {};
  return Object.entries(graph.config).flatMap(([key, item]) =>
    Object.hasOwn(before, key) &&
    item.isSensitive === false &&
    !Object.hasOwn(errors, key) &&
    (loadedText(item) ?? '') !== before[key]
      ? [key]
      : [],
  );
}
