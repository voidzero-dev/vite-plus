import nodeModule from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { errorMessage, hookError } from '../utils/error.ts';
import type { VarlockIntegration } from './integration.ts';
import { addHiddenVariables } from './task-env.ts';
import type { VarlockPackage } from './varlock.ts';
import {
  findVarlockPackage,
  missingVarlockMessage,
  supportedVarlockRange,
  varlockVersionWarning,
} from './varlock.ts';

export interface VarlockModules {
  integration: VarlockIntegration;
  /** The environment of this process before varlock added resolved values. */
  userEnv: () => NodeJS.ProcessEnv;
}

/**
 * Import the runtime of `varlock`, and the varlock Vite integration, which
 * Vite+ bundles. The import loads no env: `varlock-exec.ts` defers that until
 * `loadSchema`.
 *
 * The integration imports `varlock`, and vite-plus cannot always reach the
 * copy of the project: in a workspace, vite-plus can be in the root and
 * varlock in one package. So the imports of `varlock` resolve from `varlock`.
 */
async function importFrom(varlock: VarlockPackage): Promise<VarlockModules> {
  const parentURL = pathToFileURL(path.join(varlock.root, 'package.json')).href;
  // Bun has no `registerHooks`. There, vite-plus must reach varlock itself.
  const hooks = nodeModule.registerHooks?.({
    resolve: (specifier, context, nextResolve) =>
      nextResolve(
        specifier,
        /^varlock(?:\/|$)/.test(specifier) ? { ...context, parentURL } : context,
      ),
  });
  try {
    // varlock's runtime copies `process.env` when `varlock/env` first loads,
    // which must be before `loadSchema`.
    const { NODE_ENV } = process.env;
    const { getPreInjectionProcessEnv } = await import('varlock/env');
    // Below `vp dotenv exec`, the runtime applies the env of that command
    // again, and removes a `NODE_ENV` without a value there. Vite set it for
    // this command, and a build without it is a development build.
    if (NODE_ENV !== undefined) {
      process.env.NODE_ENV ??= NODE_ENV;
    }
    const integration = await import('@varlock/vite-integration');
    return { integration, userEnv: getPreInjectionProcessEnv };
  } finally {
    hooks?.deregister();
  }
}

let imported: Promise<VarlockModules> | undefined;

/** The modules of varlock, from the package that the project in `schemaRoot` has. */
export async function importVarlock(schemaRoot: string): Promise<VarlockModules> {
  const varlock = findVarlockPackage(schemaRoot);
  if (varlock === undefined) {
    throw hookError(`${missingVarlockMessage(schemaRoot)} Then start the command again.`);
  }
  if (imported === undefined) {
    const versionWarning = await varlockVersionWarning(varlock.version);
    if (versionWarning !== undefined) {
      // oxlint-disable-next-line no-console -- no Vite logger exists before the config resolves.
      console.warn(versionWarning);
    }
    addHiddenVariables(schemaRoot);
    imported ??= importFrom(varlock);
  }
  try {
    return await imported;
  } catch (error) {
    // A dev server that runs can load the schema after an install.
    imported = undefined;
    throw hookError(
      `Could not load varlock ${varlock.version} from ${varlock.root}: ${errorMessage(error)}. This version of Vite+ supports varlock ${supportedVarlockRange()}.`,
    );
  }
}
