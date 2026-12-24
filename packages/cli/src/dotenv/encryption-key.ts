// The key for `@encryptInjectedEnv`, in `_VARLOCK_ENV_KEY`. With
// `ssrInjectMode: 'resolved-env'`, a build encrypts the env in the server output
// with it, and the server needs the same key.
//
// varlock creates a key when the user has none: for a dev server, and for
// `varlock/auto-load`. Only this process has that key. The integration refuses it
// in a build, but it takes the command of the last config in the process: a
// plugin can start a dev server or a preview server in a build.

import { hookError } from '../utils/error.ts';
import { processState } from './process-state.ts';

/** The key that this process has, if any. */
export function currentKey(): string | undefined {
  const { _VARLOCK_ENV_KEY: key } = process.env;
  return key === '' ? undefined : key;
}

/** Record the key that varlock created since this process had the key `before`, if any. */
export function recordTemporaryKey(before: string | undefined): void {
  const key = currentKey();
  if (key !== undefined && key !== before) {
    (processState().temporaryKeys ??= new Set()).add(key);
  }
}

/**
 * Record the key that `varlock/auto-load` created, if the user set none in
 * `userEnv`. vite.config.ts can set its own key after that import, but `decrypt`
 * cannot read the env of this process with that one.
 */
export function recordAutoLoadKey(
  { _VARLOCK_ENV_KEY: ownKey, VARLOCK_ENV_KEY: alias }: NodeJS.ProcessEnv,
  decrypt: (blob: string, key: string) => string,
): void {
  const { __VARLOCK_ENV: blob = '' } = process.env;
  const key = currentKey();
  if (ownKey || alias || key === undefined) {
    return;
  }
  try {
    decrypt(blob, key);
    recordTemporaryKey(undefined);
  } catch {
    // varlock created no key, or the config replaced it.
  }
}

/** Stop a build whose output would need a key that no server has. */
export function requireOwnKey(): void {
  const key = currentKey();
  if (key === undefined || processState().temporaryKeys?.has(key) === true) {
    throw hookError(
      'The build writes the env into the server output, and the schema has `@encryptInjectedEnv`, but `_VARLOCK_ENV_KEY` is not set. Create a key with `vp exec varlock generate-key`, and set it for the build and for the server. See https://varlock.dev/guides/encrypted-deployments/.',
    );
  }
}
