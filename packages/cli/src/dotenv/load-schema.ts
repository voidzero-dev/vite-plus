import path from 'node:path';

import { hookError } from '../utils/error.ts';
import { environmentFiles, loadedEnvironment } from './integration.ts';
import { currentLoadRequest, requestLoad } from './load-request.ts';
import { loadedSchemaRoot, recordLoadedSchema } from './process-schema.ts';
import { trackVariables, variablesHiddenFrom } from './task-env.ts';
import type { VarlockModules } from './varlock-modules.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

// varlock splits the command line that Vite+ passes at spaces, and can run it
// in a shell on Windows.
const ENVIRONMENT_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}_.:@+-]*$/u;

export interface LoadOptions {
  /** The Vite mode. */
  mode: string;
  /**
   * Whether the config is a test project. The projects share one env, and
   * `loadForProjects` decides about it later. Until then, the mode of the first
   * load stays, and errors are silent.
   */
  isProvisional?: boolean;
  isBuild?: boolean;
  /** Whether the output of the command has the resolved secrets. */
  outputHasSecrets?: boolean;
}

/** Resolve the env of the first config, unless vite.config.ts did it with `varlock/auto-load`. */
function loadFirst(
  { integration, userEnv }: VarlockModules,
  schemaRoot: string,
  mode: string,
): void {
  // The integration adopts the env that `varlock/auto-load` loaded. That load
  // knows neither the Vite mode nor the variables that a cached task hides.
  const adopted = integration.varlockLoadedEnv;
  if (adopted === undefined) {
    integration.ensureVarlockEnvFresh(schemaRoot);
    return;
  }
  const files =
    loadedEnvironment(adopted) === undefined
      ? environmentFiles(adopted.basePath ?? schemaRoot, mode)
      : [];
  if (files.length > 0) {
    const names = files.map((file) => path.basename(file)).join(' and ');
    // oxlint-disable-next-line no-console -- no Vite logger exists before the config resolves.
    console.warn(
      `vite.config.ts loads the env with \`varlock/auto-load\`, which does not know the Vite mode "${mode}", so the config did not see the values of ${names}. \`ENV\` and \`import.meta.env\` have them. To load the same files in both places, select the environment with \`@currentEnv\` in ${DOTENV_SCHEMA_FILE}.`,
    );
  }
  if (files.length > 0 || Object.keys(variablesHiddenFrom(adopted, userEnv())).length > 0) {
    integration.refreshVarlockEnv(schemaRoot);
  } else {
    integration.ensureVarlockEnvFresh(schemaRoot);
  }
}

/**
 * Whether a load for a config with these options accepts a missing value of an
 * item with `@dynamic=boot`. A build does, because varlock checks the value when
 * the server starts. A server with the values in its output has no such check.
 * After a build, a dev server of the same process does too: a framework can
 * start one in a build, and with the same mode, it uses the env of the build.
 */
function acceptsMissingBootValues({ isBuild, outputHasSecrets }: LoadOptions): boolean {
  return (
    outputHasSecrets !== true &&
    (isBuild === true || currentLoadRequest()?.allowsMissingBootValues === true)
  );
}

/** Whether the last load was the one for a config with `options`. */
function isLastLoad(schemaRoot: string, options: LoadOptions): boolean {
  const last = currentLoadRequest();
  return (
    loadedSchemaRoot() === schemaRoot &&
    last !== undefined &&
    (options.isProvisional === true ||
      (last.environment === options.mode &&
        last.allowsMissingBootValues === acceptsMissingBootValues(options)))
  );
}

/**
 * Resolve the env for a config with `mode`.
 *
 * The Vite mode is the environment of a schema without `@currentEnv`, so
 * varlock loads the env files that Vite loads, in the same order: `.env`,
 * `.env.local`, `.env.[mode]`, and `.env.[mode].local`. varlock ignores the
 * mode for a schema with `@currentEnv`.
 *
 * A later config with the same mode, such as the SSR build of a framework,
 * keeps the loaded env unless a file changed.
 */
function resolveEnv(varlock: VarlockModules, schemaRoot: string, options: LoadOptions): void {
  const { integration } = varlock;
  const { mode, isProvisional = false } = options;
  const previous = currentLoadRequest();
  if (previous !== undefined && isLastLoad(schemaRoot, options)) {
    requestLoad({ ...previous, isProvisional });
    integration.ensureVarlockEnvFresh(schemaRoot);
    return;
  }
  if (!ENVIRONMENT_NAME.test(mode)) {
    throw hookError(
      `varlock cannot load the env files of the Vite mode "${mode}". Use a mode of letters, digits, and ".", "_", or "-".`,
    );
  }
  requestLoad({
    environment: mode,
    varlockDirectory: varlock.directory,
    allowsMissingBootValues: acceptsMissingBootValues(options),
    isProvisional,
  });
  if (previous === undefined) {
    loadFirst(varlock, schemaRoot, mode);
  } else {
    integration.refreshVarlockEnv(schemaRoot);
  }
}

/** Load the schema in `schemaRoot` into this process. */
export function loadSchema(
  varlock: VarlockModules,
  schemaRoot: string,
  options: LoadOptions,
): void {
  const { integration, userEnv } = varlock;
  resolveEnv(varlock, schemaRoot, options);
  recordLoadedSchema(schemaRoot, varlock);
  const graph = integration.varlockLoadedEnv;
  if (graph !== undefined) {
    trackVariables(graph, { secrets: options.outputHasSecrets === true, userEnv: userEnv() });
  }
}

/**
 * Load the env of a build again when another config replaced it, such as the
 * one of a dev server that a plugin started. A changed env file is no reason:
 * the config of the build has the values of the first load.
 */
export function restoreSchema(
  varlock: VarlockModules,
  schemaRoot: string,
  options: LoadOptions,
): void {
  if (!isLastLoad(schemaRoot, options)) {
    loadSchema(varlock, schemaRoot, options);
  }
}
