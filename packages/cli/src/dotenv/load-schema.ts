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
 * Resolve the env for a config with `mode`.
 *
 * The Vite mode is the environment of a schema without `@currentEnv`, so
 * varlock loads the env files that Vite loads, in the same order: `.env`,
 * `.env.local`, `.env.[mode]`, and `.env.[mode].local`. varlock ignores the
 * mode for a schema with `@currentEnv`.
 *
 * A build accepts a missing value of an item with `@dynamic=boot`, because
 * varlock checks it when the server starts. A server with the values in its
 * output has no such check.
 *
 * A later config with the same mode, such as the SSR build of a framework,
 * keeps the loaded env unless a file changed.
 */
function resolveEnv(
  varlock: VarlockModules,
  schemaRoot: string,
  { mode, isProvisional = false, isBuild, outputHasSecrets }: LoadOptions,
): void {
  const { integration } = varlock;
  const previous = currentLoadRequest();
  // A framework can start a dev server in a build. It uses the env of the build.
  const allowsMissingBootValues =
    outputHasSecrets !== true && (isBuild === true || previous?.allowsMissingBootValues === true);
  if (
    loadedSchemaRoot() === schemaRoot &&
    previous !== undefined &&
    (isProvisional ||
      (previous.environment === mode &&
        previous.allowsMissingBootValues === allowsMissingBootValues))
  ) {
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
    allowsMissingBootValues,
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
