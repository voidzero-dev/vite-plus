import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { errorCode } from './utils/error.ts';
import { isObjectValue, parseJsonObject } from './utils/json-value.ts';

/**
 * Resolve an entry of the Rolldown that the CLI's `vite` uses, such as
 * `rolldown` or `rolldown/filter`.
 *
 * The bundled tsdown contains no Rolldown. Core exports its copy as
 * `vite/rolldown`. An override can replace core with upstream Vite, which
 * depends on `rolldown` instead. In both cases, tsdown and the plugins that a
 * project imports from `vite` use one Rolldown.
 */
export function resolveRolldown(entry: string, modulePath: string): string {
  if (!process.features.require_module) {
    throw new Error(
      '`vp pack` loads Rolldown with `require()`. Remove `--no-experimental-require-module` ' +
        'or `--no-require-module` from the Node.js options.',
    );
  }
  const cliRequire = createRequire(modulePath);
  let manifestPath: string;
  try {
    manifestPath = cliRequire.resolve('vite/package.json');
  } catch (error) {
    throw new Error('Could not resolve the bundled Vite dependency. Run `vp install`.', {
      cause: error,
    });
  }
  try {
    return cliRequire.resolve(`vite/${entry}`);
  } catch (error) {
    if (errorCode(error) !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error;
    }
  }
  // A parent `node_modules` can contain a Rolldown that this Vite does not use.
  const { name, version, dependencies } = parseJsonObject(readFileSync(manifestPath, 'utf8'));
  const label = `${[name, version].filter((part) => typeof part === 'string').join('@')} at ${manifestPath}`;
  if (!isObjectValue(dependencies) || !('rolldown' in dependencies)) {
    throw new Error(
      `\`vp pack\` uses the Rolldown of Vite 8 or later, but ${label} does not depend on \`rolldown\`. ` +
        'Update the override of `vite`, then run `vp install`.',
    );
  }
  try {
    return createRequire(manifestPath).resolve(entry);
  } catch (error) {
    if (errorCode(error) !== 'MODULE_NOT_FOUND') {
      throw error;
    }
    throw new Error(`Could not resolve \`${entry}\` from ${label}. Run \`vp install\`.`, {
      cause: error,
    });
  }
}
