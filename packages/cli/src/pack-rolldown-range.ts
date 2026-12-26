import tsdownPkg from 'tsdown/package.json' with { type: 'json' };
import { satisfies } from 'verkit';

import { VITE_PLUS_CORE_NAME } from './utils/constants.ts';
import type { JsonObject } from './utils/json-value.ts';

/**
 * Describe a Rolldown that the bundled tsdown does not declare. Core always has
 * a matching version. An override of `vite` can bring another one, and a build
 * can then fail or emit different declarations.
 */
export function describeRolldownMismatch(
  vite: JsonObject,
  rolldownVersion: string,
): string | undefined {
  const { version, dependencies } = tsdownPkg;
  if (
    vite.name === VITE_PLUS_CORE_NAME ||
    satisfies(rolldownVersion, dependencies.rolldown, { includePrerelease: true })
  ) {
    return undefined;
  }
  const label = [vite.name, vite.version].filter((part) => typeof part === 'string').join('@');
  return `The bundled tsdown v${version} supports Rolldown ${dependencies.rolldown}, but ${label} uses Rolldown v${rolldownVersion}.`;
}
