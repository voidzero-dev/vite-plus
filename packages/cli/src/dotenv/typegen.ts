/** The module that Vite+ projects import `ENV` from. */
export const VITE_PLUS_DOTENV_MODULE = 'vite-plus/dotenv';

const VARLOCK_ENV_BLOCK = /declare module 'varlock\/env' \{[\s\S]*?\n\}\n/;
const VARLOCK_ENV_IMPORT = "import { ENV as _ENV } from 'varlock/env';";

/**
 * Make the output of varlock's `@generateTsTypes` generator type
 * `vite-plus/dotenv` too.
 *
 * - With `exposeEnv=global` (the default), add a copy of the `varlock/env`
 *   augmentation for `vite-plus/dotenv`. TypeScript merges it into varlock's
 *   interfaces through the re-export, so `ENV` is typed without a direct
 *   `varlock` dependency. The `varlock/env` block stays for code that imports
 *   from there.
 * - With `exposeEnv=local`, import the runtime `ENV` from `vite-plus/dotenv`.
 *
 * Other output stays unchanged.
 */
export function addVitePlusDotenvTypes(source: string): string {
  const block = VARLOCK_ENV_BLOCK.exec(source)?.[0];
  if (block === undefined) {
    return source.replace(VARLOCK_ENV_IMPORT, () =>
      VARLOCK_ENV_IMPORT.replace('varlock/env', VITE_PLUS_DOTENV_MODULE),
    );
  }
  if (source.includes(`declare module '${VITE_PLUS_DOTENV_MODULE}'`)) {
    return source;
  }
  const copy = block.replace("'varlock/env'", `'${VITE_PLUS_DOTENV_MODULE}'`);
  return source.replace(block, () => `${block}\n${copy}`);
}
