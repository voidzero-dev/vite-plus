import type { ResolveHookSync } from 'node:module';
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
  /** The directory from which the project reaches varlock. */
  directory: string;
}

/** A hook that resolves the imports of `varlock` to the package in `root`. */
export function varlockResolver(root: string): ResolveHookSync {
  const manifest = path.join(root, 'package.json');
  const parentURL = pathToFileURL(manifest).href;
  return (specifier, context, nextResolve) => {
    if (!/^varlock(?:\/|$)/.test(specifier) || context.parentURL === parentURL) {
      return nextResolve(specifier, context);
    }
    // For the `require()` of a CommonJS config, Node.js ignores another
    // `parentURL`. The conditions are a `Set` in some versions.
    if (new Set(context.conditions).has('require')) {
      const file = nodeModule.createRequire(manifest).resolve(specifier);
      return { url: pathToFileURL(file).href, shortCircuit: true };
    }
    return nextResolve(specifier, { ...context, parentURL });
  };
}

/**
 * Import the runtime of `varlock`, and the varlock Vite integration, which
 * Vite+ bundles. The import loads no env: `varlock-exec.ts` defers that until
 * `loadSchema`.
 *
 * The integration imports `varlock`, and vite-plus cannot always reach the
 * copy of the project: in a workspace, vite-plus can be in the root and
 * varlock in one package.
 */
async function importFrom({ root, directory }: VarlockPackage): Promise<VarlockModules> {
  // Bun has no `registerHooks`. There, vite-plus must reach varlock itself.
  const hooks = nodeModule.registerHooks?.({ resolve: varlockResolver(root) });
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
    return { integration, userEnv: getPreInjectionProcessEnv, directory };
  } finally {
    hooks?.deregister();
  }
}

let imported: Promise<VarlockModules> | undefined;

/**
 * The modules of varlock, from the package that the app in `root` has, or else
 * the one that `schemaRoot` reaches. They can be in different directories.
 */
export async function importVarlock(root: string, schemaRoot: string): Promise<VarlockModules> {
  const varlock = findVarlockPackage(root, schemaRoot);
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
