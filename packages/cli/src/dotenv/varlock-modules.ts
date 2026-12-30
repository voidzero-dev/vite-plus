import type { ModuleHooks, ResolveHookSync } from 'node:module';
import nodeModule from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { errorMessage, hookError } from '../utils/error.ts';
import { recordAutoLoadKey } from './encryption-key.ts';
import type { VarlockIntegration } from './integration.ts';
import { loadedPaths, TEST_ENV_MARK, VARLOCK_VARIABLE } from './integration.ts';
import { recordAppliedGraph } from './load-request.ts';
import { PARENT_VALUES, recordParentValues } from './parent-env.ts';
import { processState } from './process-state.ts';
import { addHiddenVariables, hiddenVariable } from './task-env.ts';
import type { VarlockPackage } from './varlock.ts';
import {
  findVarlockPackage,
  missingVarlockMessage,
  readSchemas,
  supportedVarlockRange,
  varlockVersionWarning,
} from './varlock.ts';

export interface VarlockModules {
  integration: VarlockIntegration;
  /** The environment of this process before varlock added resolved values. */
  userEnv: () => NodeJS.ProcessEnv;
  /**
   * Let varlock forget the loaded env: the values of `ENV`, and the secrets that
   * it masks in the console and that stop a response of `vp dev`. The next load
   * gives it new ones.
   */
  forgetEnv: () => void;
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

/** Set `process.env` back to `environment`, and keep the variables of varlock itself. */
function resetEnvironment(environment: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(process.env)) {
    if (!(name in environment) && !VARLOCK_VARIABLE.test(name)) {
      delete process.env[name];
    }
  }
  Object.assign(process.env, environment);
}

/** What all copies of varlock share in a process: the fields that Vite+ reads. */
interface VarlockEnvState {
  /** The copy of `process.env` from the first import of varlock. */
  originalProcessEnv: NodeJS.ProcessEnv;
  /** The variables that varlock wrote last. */
  injectedProcessEnvKeys?: ReadonlyArray<string>;
}

/** The variables that Vite+ sets for the processes below this one. */
const FOR_CHILDREN = new Set([TEST_ENV_MARK, PARENT_VALUES]);

/**
 * Let varlock set back only the variables that it wrote. Before it writes the
 * values of a graph, also when server code imports varlock, it sets each variable
 * back to its copy of the environment. But vite.config.ts, a plugin, or a script
 * can have changed one since. So the copy takes the variables as they are, each
 * time varlock reads its names.
 */
function keepChangedVariables(): void {
  const holder: typeof globalThis & { __varlockEnvState?: VarlockEnvState } = globalThis;
  const { __varlockEnvState: state } = holder;
  if (state === undefined) {
    return;
  }
  state.originalProcessEnv = new Proxy(state.originalProcessEnv, {
    ownKeys(copy) {
      const written = new Set(state.injectedProcessEnvKeys);
      for (const name of Object.keys({ ...copy, ...process.env })) {
        if (written.has(name) || (VARLOCK_VARIABLE.test(name) && !FOR_CHILDREN.has(name))) {
          continue;
        }
        if (process.env[name] === undefined) {
          delete copy[name];
        } else {
          copy[name] = process.env[name];
        }
      }
      return Reflect.ownKeys(copy);
    },
  });
}

/**
 * Resolve the imports of `varlock` to the package in `root`. Bun has no
 * `registerHooks`, and it throws in a test file of the Vitest pools `vmThreads` and
 * `vmForks`. There, vite-plus must reach varlock itself.
 */
function registerResolver(root: string): ModuleHooks | undefined {
  try {
    return nodeModule.registerHooks?.({ resolve: varlockResolver(root) });
  } catch {
    return undefined;
  }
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
async function importFrom(
  { root, directory }: VarlockPackage,
  mode: string,
): Promise<VarlockModules> {
  const hooks = registerResolver(root);
  // This process can have an env already, from `vp dotenv exec`, or from
  // `varlock/auto-load` in vite.config.ts. Then each import applies that env
  // again, and so undoes what Vite and the config changed after it. For example,
  // a build without the `NODE_ENV` of Vite is a development build.
  const environment = '__VARLOCK_ENV' in process.env ? { ...process.env } : undefined;
  try {
    // varlock's runtime copies `process.env` when `varlock/env` first loads,
    // which must be before `loadSchema`.
    const { getPreInjectionProcessEnv, initVarlockEnv } = await import('varlock/env');
    const userEnv = { ...getPreInjectionProcessEnv() };
    const { decryptEnvBlobSync } = await import('varlock/encrypt-env');
    recordAutoLoadKey(userEnv, decryptEnvBlobSync);
    keepChangedVariables();
    // The integration copies `process.env` too, for its loads.
    if (environment !== undefined) {
      resetEnvironment(environment);
    }
    const integration = await import('@varlock/vite-integration');
    if (environment !== undefined) {
      resetEnvironment(environment);
    }
    if (integration.varlockLoadedEnv !== undefined) {
      recordAppliedGraph(integration.varlockLoadedEnv, mode);
    }
    const parent = recordParentValues(
      (name) => userEnv[name] ?? hiddenVariable(name),
      decryptEnvBlobSync,
    );
    if (parent !== undefined && hiddenVariable('__VARLOCK_ENV') !== undefined) {
      // A cached task then runs again when one of these files changes. They say
      // which values are secrets.
      readSchemas(loadedPaths(parent));
    }
    return {
      integration,
      userEnv: () => userEnv,
      forgetEnv() {
        // Server code of `vp dev` has the env here with `'resolved-env'`, and
        // `initVarlockEnv` takes it first.
        Reflect.deleteProperty(globalThis, '__varlockLoadedEnv');
        const graph = { config: {}, sources: [], settings: {} };
        Object.assign(process.env, { __VARLOCK_ENV: JSON.stringify(graph) });
        initVarlockEnv();
      },
      directory,
    };
  } finally {
    hooks?.deregister();
  }
}

/**
 * The modules of varlock, from the package that the app in `root` has, or else
 * the one that `schemaRoot` reaches. They can be in different directories. `mode`
 * is the Vite mode of the config that needs them.
 */
export async function importVarlock(
  root: string,
  schemaRoot: string,
  mode: string,
): Promise<VarlockModules> {
  const varlock = findVarlockPackage(root, schemaRoot);
  if (varlock === undefined) {
    throw hookError(`${missingVarlockMessage(schemaRoot)} Then start the command again.`);
  }
  const state = processState();
  if (state.varlock === undefined) {
    const versionWarning = await varlockVersionWarning(varlock.version);
    if (versionWarning !== undefined) {
      // oxlint-disable-next-line no-console -- no Vite logger exists before the config resolves.
      console.warn(versionWarning);
    }
    addHiddenVariables(schemaRoot);
    state.varlock ??= importFrom(varlock, mode);
  }
  try {
    return await state.varlock;
  } catch (error) {
    // A dev server that runs can load the schema after an install.
    state.varlock = undefined;
    throw hookError(
      `Could not load varlock ${varlock.version} from ${varlock.root}: ${errorMessage(error)}. This version of Vite+ supports varlock ${supportedVarlockRange()}.`,
    );
  }
}
